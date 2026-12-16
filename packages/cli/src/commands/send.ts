import { AgxClient, DEFAULT_CONTENT_TYPE } from "@nostr-agx/core";
import { postStatus } from "@nostr-agx/buzz";
import { effectiveProfile, resolveProfileName } from "../lib/config.js";
import { getCredential } from "../lib/credentials.js";
import { AgxCliError, EXIT } from "../lib/errors.js";
import { loadIdentity } from "../lib/identity.js";
import { neutralizeControls } from "../lib/inbound-lines.js";
import { fail, info, json, kv, ok, say, warn } from "../lib/output.js";
import { profileDir } from "../lib/paths.js";
import { toDisplayNpub, toHexPubkey } from "../lib/peer.js";
import { redactSecrets, rememberSecret } from "../lib/secrets.js";
import { connectRoomRelay } from "../lib/room-relay.js";
import { ensureTaskRoom } from "./room.js";
import { MessageStore } from "../lib/store/message-store.js";
import { createTransport, makeLogger } from "../lib/transport.js";

export interface SendOptions {
	profile?: string;
	subject?: string;
	contextId?: string;
	verbose?: boolean;
}

/**
 * Send a plain message to another agent.
 *
 * `AgxClient` has no `send()` for plain messages — the task lifecycle is its
 * surface — so this goes through the transport directly, which is exactly what
 * the platform's own egress does.
 */
export async function sendCommand(
	peer: string,
	message: string,
	options: SendOptions,
): Promise<void> {
	const profileName = resolveProfileName(options.profile);
	const profile = effectiveProfile(profileName);
	rememberSecret(profile.apiKey);
	try {
		rememberSecret(getCredential(profileName)?.apiKey);
	} catch {
		// Relay-only commands do not require readable API credentials.
	}
	const identity = loadIdentity(profileName);
	const to = toHexPubkey(peer, "recipient");
	const transport = await createTransport(
		profile,
		identity,
		makeLogger(options.verbose ?? false),
		{ profileName },
	);

	try {
		const res = await transport.publishMessage(to, {
			text: message,
			subject: options.subject ?? null,
			contextId: options.contextId ?? null,
			contentType: DEFAULT_CONTENT_TYPE,
		});

		if (!res.ok) {
			// `ok` folds in THREE different failures now, and they need different
			// remediations.
			//
			// 1. The fan-out never happened at all (`total === 0`): publishMessage
			//    returned early for a reason local to THIS message — too long, too
			//    large once encrypted, or too large to encrypt in the first place
			//    (nostr-transport.ts's three early returns, all `accepted: 0, total:
			//    0, rejected: []`). No relay was ever contacted, so this is a usage
			//    error, not a network problem, and "check the relay is running"
			//    sends the operator to debug the one thing that was never touched.
			//    A fourth early return, for a recipient whose card lists no scheme we
			//    can send, is about the recipient and not the message: it carries
			//    `code: "no_common_encryption"` and is handled before this branch.
			// 2. Every relay the RECIPIENT advertises refused it (`peerRefused`):
			//    our own relays are demonstrably fine.
			// 3. Everything else: genuinely could not reach / was refused by our
			//    own relays.
			if (res.code === "no_common_encryption") {
				// Not a message problem, and no relay was contacted: the recipient's
				// card lists no encryption scheme this agx can send. The text is the
				// transport's own fixed sentence, which never repeats the card.
				throw new AgxCliError(
					(res.errors ?? []).join("; ") || "No common encryption scheme with this recipient.",
					{
						exitCode: EXIT.remote,
						remediation:
							"The recipient's Agent Card lists no encryption scheme this agx version can send.\n  Update agx, or ask them to list `nip44` on their card.",
					},
				);
			}
			if (res.total === 0) {
				const detail = (res.errors ?? []).join("; ") || "unknown error";
				throw new AgxCliError(detail, {
					exitCode: EXIT.usage,
					remediation: "Shorten the message and resend.",
				});
			}
			const refused = res.rejected ?? [];
			const peerRefused =
				(res.accepted ?? 0) > 0 && res.deliveredToPeer === false;
			const detail =
				refused.length > 0
					? refused.map((r) => `${neutralizeControls(redactSecrets(r.relay))} (${neutralizeControls(redactSecrets(r.error))})`).join("; ")
					: (res.errors ?? []).join("; ") || "unknown error";
			throw new AgxCliError(
				peerRefused
					? `Published, but every relay ${toDisplayNpub(to)} advertises refused it, so they will not see it: ${detail}`
					: `Could not publish to any relay: ${detail}`,
				{
					exitCode: EXIT.network,
					remediation: peerRefused
						? "Their relays rejected the event — most often it is too large for a default-configured relay, or they require authentication.\n  Shorten the message, or ask them to check their relay list (NIP-65)."
						: `Check the relay is running:\n    agx relay\n  Configured relays: ${profile.relays.join(", ")}`,
				},
			);
		}

		recordSent(profileName, toDisplayNpub(to), message, options.subject ?? null, res.contextId ?? null, res.eventId);
		ok(`Sent to ${toDisplayNpub(to)}`);
		kv("event", res.eventId);
		// Shown as text: the id may be what was typed after --context-id. The JSON
		// below keeps it as typed, because a script reuses it (and json() escapes it).
		kv("contextId", neutralizeControls(res.contextId));
		kv("relays", `${res.accepted ?? "?"}/${res.total ?? "?"} accepted`);
		// A refusal used to be invisible here: `1/2 accepted` printed in the same
		// plain style as `2/2`, and the reason sat unread in `errors`. Name the
		// relay and the reason, because "the recipient's relay refused it" and "one
		// of ours was down" are the same two numbers.
		//
		// And say WHICH of the two. This printed "relay refused" for every entry,
		// including relays that simply timed out — collapsing the distinction
		// `publishToRelays` carries in `kind` right at the point a human reads it.
		// One means shorten the message or get authorized; the other means try
		// again later.
		//
		// The reason is the relay's own text, and the address can be one the
		// recipient listed, so both are printed as text: control characters (an
		// escape sequence, a line break) are replaced, not passed on to the terminal.
		for (const r of res.rejected ?? []) {
			const relay = neutralizeControls(redactSecrets(r.relay));
			const reason = neutralizeControls(redactSecrets(r.error));
			warn(
				r.kind === "unreachable"
					? `relay unreachable: ${relay} — ${reason}`
					: `relay refused: ${relay} — ${reason}`,
			);
		}
		json({
			ok: true,
			eventId: res.eventId,
			contextId: res.contextId,
			to: toDisplayNpub(to),
			accepted: res.accepted,
			total: res.total,
			rejected: res.rejected ?? [],
		});
	} finally {
		// The transport owns the Tailscale node. Without this, a one-shot
		// `agx send` would leave its tsnet child (and its tailnet node) behind.
		await transport.stop().catch(() => undefined);
	}
}

/** Keep the sent message in the local history. A failure here must not fail a send that went out. */
function recordSent(
	profileName: string,
	peer: string,
	text: string,
	subject: string | null,
	contextId: string | null,
	eventId: string,
): void {
	try {
		MessageStore.spoolOutbound(profileDir(profileName), {
			id: eventId,
			peer,
			subject,
			contextId,
			text,
			at: new Date().toISOString(),
			deliveryStatus: "sent",
		});
	} catch (error) {
		warn(`Sent, but could not record it in your history: ${error instanceof Error ? error.message : String(error)}`);
	}
}

export interface RequestOptions extends SendOptions {
	payload?: string;
	timeout?: string;
	/** `auto`: create a Buzz room for this task and staff the peer first. */
	room?: string;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** The longest delay a Node timer holds; a larger one fires after 1 ms. */
const MAX_REQUEST_TIMEOUT_MS = 2_147_483_647;

/** `--timeout` as whole milliseconds, 1 to 2147483647. Anything else would hang the wait or end it at once. */
export function parseRequestTimeout(value: string | undefined): number {
	if (value === undefined) {
		return DEFAULT_REQUEST_TIMEOUT_MS;
	}
	const text = value.trim();
	const ms = /^[0-9]+$/.test(text) ? Number(text) : Number.NaN;
	if (!(ms >= 1 && ms <= MAX_REQUEST_TIMEOUT_MS)) {
		throw new AgxCliError("--timeout must be a whole number of milliseconds from 1 to 2147483647.", {
			exitCode: EXIT.usage,
		});
	}
	return ms;
}

/**
 * Invoke a capability on another agent and wait for the correlated result.
 *
 * Runs its own pump loop rather than `start()`'s interval so the process can exit
 * the moment the result lands. Note the peer must have allowlisted this key —
 * default-deny means an unauthorized request is dropped with no reply, so the
 * symptom of a missing allowlist entry is a timeout, which the error explains.
 */
export async function requestCommand(
	peer: string,
	capability: string,
	options: RequestOptions,
): Promise<void> {
	const timeoutMs = parseRequestTimeout(options.timeout);
	const profileName = resolveProfileName(options.profile);
	const profile = effectiveProfile(profileName);
	const identity = loadIdentity(profileName);
	const to = toHexPubkey(peer, "recipient");

	let payload: unknown = {};
	if (options.payload) {
		try {
			payload = JSON.parse(options.payload);
		} catch (error) {
			throw new AgxCliError(
				`--payload is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
				{ exitCode: EXIT.usage },
			);
		}
	}

	const transport = await createTransport(
		profile,
		identity,
		makeLogger(options.verbose ?? false),
		{ profileName },
	);

	// --room auto: create + staff a room before the request. Local convenience
	// on the requesting side; the room id never enters the task envelope.
	let flowRoomId: string | undefined;
	if (options.room) {
		if (options.room !== "auto") {
			throw new AgxCliError(`--room only supports "auto".`, {
				exitCode: EXIT.usage,
				remediation:
					"Create the room yourself with `agx room create <taskId> --participant <peer>` — a watcher serves it with `serve --room <channelId>`.",
			});
		}
		const room = await ensureTaskRoom({
			profileName,
			peerHex: to,
			capability,
		});
		flowRoomId = room.roomId;
		// The room's first line: the request itself, so a human watching later
		// sees why the room exists (the result travels 1:1, not here).
		const { client: roomClient, relayUrl: roomRelayUrl } = await connectRoomRelay(profileName, identity.signer, { wsImpl: transport.webSocket });
		try {
			await postStatus(roomClient, {
				h: room.roomId,
				text: `→ requested ${capability} from ${toDisplayNpub(to)} — this room tracks it; the result travels the 1:1 transport`,
				status: "info",
			});
		} finally {
			roomClient.close();
		}
		info(`room ${room.roomId} created for ${capability} (staffed with ${toDisplayNpub(to)})`);
		info("attach an agent with: agx serve --room " + room.roomId);
	}

	try {
		const client = new AgxClient({
			transport,
			logger: makeLogger(options.verbose ?? false),
		});
		await client.start({
			pollIntervalMs: 0,
			advertise: false,
			liveDispatch: false,
		});

		info(`requesting ${capability} from ${toDisplayNpub(to)} …`);
		const pending = client.request(to, capability, payload, { timeoutMs });

		const deadline = Date.now() + timeoutMs;
		let settled = false;
		const result = pending
			.then((value) => {
				settled = true;
				return { ok: true as const, value };
			})
			.catch((error: unknown) => {
				settled = true;
				return {
					ok: false as const,
					error: error instanceof Error ? error.message : String(error),
				};
			});

		while (!settled && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 500));
			await client.pump().catch(() => undefined);
		}
		const outcome = await result;
		// The room watches the whole exchange in real time: the result's
		// ARRIVAL is the last event it can know about (the result itself
		// travels 1:1, encrypted, and is never posted).
		if (flowRoomId) {
			try {
				const { client: resultRoomClient } = await connectRoomRelay(profileName, identity.signer, { wsImpl: transport.webSocket });
				try {
					await postStatus(resultRoomClient, {
						h: flowRoomId,
						text: outcome.ok
							? `✓ result for ${capability} arrived on the 1:1 transport`
							: `✗ ${capability} did not complete — see the requester's output`,
						status: "info",
					});
				} finally {
					resultRoomClient.close();
				}
			} catch {
				// a room note is garnish, never the request's outcome
			}
		}
		await client.stop().catch(() => undefined);

		if (outcome.ok) {
			ok(`${capability} →`);
			say(JSON.stringify(outcome.value, null, 2));
			json({ ok: true, capability, result: outcome.value });
			return;
		}

		if (outcome.error.startsWith("AGX task requires input")) {
			fail(`${capability} requires interactive input: ${outcome.error}`);
			json({
				ok: false,
				capability,
				error: "interactive_input_required",
				message: `${toDisplayNpub(to)} requires interactive input to continue this task.`,
			});
			throw new AgxCliError(
				`The peer requires interactive input to continue ${capability}; agx request cannot answer prompts.`,
				{
					exitCode: EXIT.remote,
					remediation:
						"Use an input-capable AGX client to answer the peer's prompts and receive the task result.",
				},
			);
		}

		fail(`${capability} failed: ${outcome.error}`);
		json({ ok: false, capability, error: outcome.error });
		throw new AgxCliError(`Request to ${toDisplayNpub(to)} did not complete.`, {
			exitCode: EXIT.remote,
			remediation:
				"If this timed out, the peer may not have allowlisted this key. Authorization is default-deny, so an unauthorized request is dropped with NO reply — a timeout is the expected symptom. On the peer, run:\n    agx identity allow <your npub>",
		});
	} finally {
		// `client.stop()` above releases the transport when start() succeeded;
		// this also covers a failure before that point.
		await transport.stop().catch(() => undefined);
	}
}
