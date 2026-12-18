import { existsSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import {
	AgxClient,
	type AgxIncomingMessage,
	type AgxIncomingReceipt,
	AutoReplyGuard,
	type AutoReplyLimits,
	DEFAULT_AUTO_REPLY_LIMITS,
	DEFAULT_CONTENT_TYPE,
	type Task,
} from "@nostr-agx/core";
import { BuzzClient, postStatus, publishProfile, staffRoom, subscribeRoom } from "@nostr-agx/buzz";
import kleur from "kleur";
import { effectiveProfile, resolveProfileName } from "../lib/config.js";
import { getCredential } from "../lib/credentials.js";
import { AgxCliError, EXIT } from "../lib/errors.js";
import { loadIdentity } from "../lib/identity.js";
import { createCollector } from "../lib/inbox.js";
import { acquireLock } from "../lib/lock.js";
import {
	neutralizeControls,
	oneLineJson,
	renderInboundLines,
} from "../lib/inbound-lines.js";
import { heading, info, kv, say, shortNpub, warn } from "../lib/output.js";
import { profileDir } from "../lib/paths.js";
import { toDisplayNpub, toHexPubkey } from "../lib/peer.js";
import { RoomStatusReporter, roomFailureReason, shouldReactToRoomMessage } from "../lib/room-reporter.js";
import { redactSecrets, rememberSecret } from "../lib/secrets.js";
import {
	ActivityHub,
	ConsoleActivitySink,
	JsonlActivitySink,
	createActivityContext,
	activityJournalPath,
	type ActivityEvent,
	type ActivitySink,
	type HandlerActivityContext,
} from "../lib/activity.js";
import { loadRoomCa, resolveRoomCipher, resolveRoomEvents, resolveRoomKeyEntries, resolveRoomKeyText, resolveRoomRelayUrl, resolveVerifiedRoomAttestation } from "../lib/room-relay.js";
import {
	capabilitiesToServe,
	noTasksConflicts,
	PING_CAPABILITY,
	ROOM_LISTENER_HOOK,
	servesPing,
	unservedTaskNote,
} from "../lib/serve-tasks.js";
import { FileSeenStore, loadState, updateState } from "../lib/state.js";
import { MessageStore } from "../lib/store/message-store.js";
import { RoomStore } from "../lib/store/room-store.js";
import {
	LocalSpawnProvider,
	SPAWN_EPHEMERAL_ENV,
	SPAWN_LIFELINE_ENV,
} from "../lib/spawn-provider.js";
import { createTransport, makeLogger } from "../lib/transport.js";
import { ingestKeyShare, newSeenStore } from "../lib/keyshare-ingest.js";
import { resolveCapabilityPeer } from "../lib/dispatch.js";

/** This CLI's entry, for spawned sub-agents (a copy of THIS binary serves).
 * Resolved against the BUILT layout first (the single-file bundle at
 * dist/agx.js), with a fallback for source-layout runs; resolved lazily — at
 * spawn time — so importing this module never depends on a build. */
function resolveCliEntry(): string {
	for (const candidate of ["./agx.js", "../agx.js"]) {
		const path = fileURLToPath(new URL(candidate, import.meta.url));
		if (existsSync(path)) {
			return path;
		}
	}
	throw new Error("cannot locate the built CLI entry (dist/agx.js) — run: pnpm build");
}

/**
 * Run as a real off-platform agent: connect to relays, poll, decrypt, dispatch
 * capability handlers, and reply.
 *
 * Authorization is DEFAULT-DENY, which NIP-AGX makes normative: a registered
 * handler is executable by any pubkey that can reach the agent, so a request is
 * dropped before dispatch unless an explicit decision allows it. A denied request
 * receives NO reply — an error result would confirm this identity and its
 * capability set to an unauthenticated peer — and falls through to the plain
 * message path so nothing is lost silently.
 */

export interface ServeOptions {
	profile?: string;
	allow?: string[];
	allowAll?: boolean;
	advertise?: boolean;
	capability?: string[];
	pollInterval?: string;
	reply?: boolean;
	replyAny?: boolean;
	replyText?: string;
	maxAutoDepth?: string;
	once?: boolean;
	resetCursor?: boolean;
	handler?: string;
	verbose?: boolean;
	/** Print only the npub of a plain message from a sender off the allowlist. */
	allowedOnly?: boolean;
	/** Print the full sender npub and contextId on RECV lines. */
	fullIds?: boolean;
	/** `false` under `--no-tasks`: register no capability handler at all, so no
	 * typed task request is ever answered (no receipt, no result). */
	tasks?: boolean;
	/** `--tailscale` / `--without-tailscale`; config is the opt-in default. */
	tailscale?: boolean;
	withoutTailscale?: boolean;
	/**
	 * Post this task's status transitions into a Buzz room (NIP-29). The value is
	 * the room's channel id (from `agx room create`); the first task this serve
	 * accepts is bound to the room when the profile has no mapping for it yet.
	 * Coordination only — the task's payloads stay on the 1:1 transport.
	 */
	room?: string;
	/** The Buzz relay to post room status to (defaults to the profile's roomRelay). */
	roomRelay?: string;
	/** Which emissions the room sees: all | log (default) | status. `all` posts
	 * `debug` activity too — an LLM runner's thinking trace. */
	roomEvents?: string;
	/** PEM file to trust for a wss:// room relay with a private CA. */
	roomCa?: string;
	/** Client-side room encryption key (hex/base64, `agx room keygen` shape).
	 * Seals every kind:9 body this serve posts and opens inbound ones; the
	 * relay never sees the key. Default: AGX_ROOM_KEY, then roomKey. */
	roomKey?: string;
	/**
	 * Also LISTEN to the room: human-typed messages (prose without a `status`
	 * tag, not the serve's own) are handed to the handler module's reserved
	 * `room.message` hook, and whatever it returns is posted back into the room.
	 * Without it, serve only writes status transitions.
	 */
	roomListen?: boolean;
	/**
	 * With a room key held, act on SEALED room messages only: a plaintext
	 * kind:9 (from a member without the key) is shown but never run as a
	 * prompt. Plaintext from an unkeyed member cannot be attributed or bound
	 * the way a sealed body is, so a paranoid room turns it off entirely.
	 * Without a key this has nothing to act on and does nothing.
	 */
	roomSealedOnly?: boolean;
	/** Create sub-agents on demand when `ctx.spawn` has no peer and no agent
	 * advertises the capability. The spawned agent is a throwaway profile that
	 * serves only this one, and is torn down with its task. */
	spawnNew?: boolean;
	/** Handler template every spawned sub-agent runs (default: serve's built-in
	 * stand-in answering the spawned capability). */
	spawnHandler?: string;
	/** A profile on this host whose identity is a relay member: every spawned
	 * sub-agent mints its own bounded NIP-OA attestation from it. The parent's
	 * attestation is signed for the parent's key and would not verify for the
	 * child's, so on a relay that admits by membership a spawned child is
	 * refused until it holds an attestation of its own. */
	spawnOwner?: string;
}

/** What a `--handler` module default-exports: capability key → implementation.
 * The third argument is the activity context: `ctx.log`/`ctx.progress` emit
 * coordination lines (console, the profile journal, and — under `--room` — the
 * Buzz room), `ctx.notify` directs a line at one peer, `ctx.spawn` runs a
 * subtask on another agent over the 1:1 transport. The reserved key
 * `room.message` (only called under `serve --room --room-listen`) has a
 * different shape: it receives the inbound room message and the same context,
 * and may return the reply text. */
export type HandlerModule = Record<
	string,
	(
		payload: Record<string, unknown>,
		task: Task<Record<string, unknown>>,
		ctx?: HandlerActivityContext,
	) => unknown | Promise<unknown>
>;

/**
 * Load a handler module by path. This is the seam a third-party runtime plugs
 * into — the module is free to call anything (an HTTP service, an LLM, a rules
 * engine); the protocol does not care what a capability is implemented with.
 */
async function loadHandlerModule(
	path: string | undefined,
): Promise<HandlerModule> {
	if (!path) {
		return {};
	}
	const resolved = resolve(process.cwd(), path);
	if (!existsSync(resolved)) {
		throw new AgxCliError(`Handler module not found: ${resolved}`, {
			exitCode: EXIT.usage,
			remediation:
				"Pass a path to a JS module that default-exports { capability: handler }:\n    agx serve --handler ./my-runtime.mjs",
		});
	}
	let mod: { default?: unknown };
	try {
		mod = await import(pathToFileURL(resolved).href);
	} catch (error) {
		throw new AgxCliError(
			`Could not load handler module ${resolved}: ${error instanceof Error ? error.message : String(error)}`,
			{ exitCode: EXIT.usage },
		);
	}
	const exported = mod.default;
	if (!exported || typeof exported !== "object") {
		throw new AgxCliError(
			`${resolved} must default-export an object mapping capability keys to functions.`,
			{
				exitCode: EXIT.usage,
				remediation:
					'export default {\n      "invoice.review": async (payload) => ({ approved: payload.amount < 10000 }),\n    };',
			},
		);
	}
	const handlers: HandlerModule = {};
	for (const [key, value] of Object.entries(
		exported as Record<string, unknown>,
	)) {
		if (typeof value !== "function") {
			throw new AgxCliError(
				`Handler "${key}" in ${resolved} is not a function.`,
				{ exitCode: EXIT.usage },
			);
		}
		handlers[key] = value as HandlerModule[string];
	}
	return handlers;
}

/** `--max-auto-depth`: a whole number from 0 to 255 (the largest depth the wire
 * carries). The value is not echoed back: a mistyped command line can hold
 * anything. */
function parseMaxAutoDepth(raw: string | undefined): number {
	const text = (raw ?? "4").trim();
	if (!/^\d{1,3}$/.test(text) || Number(text) > 255) {
		throw new AgxCliError("--max-auto-depth must be a whole number from 0 to 255.", {
			exitCode: EXIT.usage,
			remediation: "0 sends no automated reply; the default is 4:\n    agx serve --max-auto-depth 4",
		});
	}
	return Number(text);
}

export async function serveCommand(options: ServeOptions): Promise<void> {
	// Checked before the lock and the relays: a contradictory command line should
	// fail fast and touch nothing.
	const conflicts = noTasksConflicts(options);
	if (conflicts.length > 0) {
		throw new AgxCliError(
			`--no-tasks serves no capability, so it cannot be combined with ${conflicts.join(", ")}.`,
			{
				exitCode: EXIT.usage,
				remediation:
					"Drop --no-tasks to serve capabilities, or drop the flags above to only watch:\n    agx serve --no-reply --no-tasks --allowed-only --full-ids",
			},
		);
	}
	/** Ceiling on the automated-reply depth this responder will answer at. Lower
	 * than the SPEC's reference 8 because this is a demo echo responder — four
	 * exchanges is more than enough to show correlation working. 0 sends no
	 * automated reply at all. */
	const maxAutoDepth = parseMaxAutoDepth(options.maxAutoDepth);
	const tasksEnabled = options.tasks !== false;
	const profileName = resolveProfileName(options.profile);
	const profile = effectiveProfile(profileName);
	rememberSecret(profile.apiKey);
	try {
		rememberSecret(getCredential(profileName)?.apiKey);
	} catch {
		// Relay-only commands do not require readable API credentials.
	}
	const identity = loadIdentity(profileName);
	// `--room-sealed-only` has nothing to act on without a room key: every room
	// message arrives UNSEALED and the plaintext lines would be run as prompts,
	// which is exactly what the flag is there to refuse. Fail the run instead.
	// The per-room keyring counts as holding a key: a serve armed only through
	// key shares holds no single key, but it is not unsealed either.
	if (options.roomSealedOnly === true && resolveRoomKeyText(options.roomKey, profile) === undefined && Object.keys(profile.roomKeys ?? {}).length === 0) {
		throw new AgxCliError(
			"--room-sealed-only is set, but no room key resolved (--room-key / AGX_ROOM_KEY / config set roomKey / the profile's roomKeys): every room message arrives UNSEALED, so plaintext room lines would be run as prompts. Give this serve a key, or drop the flag.",
			{ exitCode: EXIT.usage },
		);
	}
	// The pinned `--room`'s key and attestation are resolved and validated
	// BEFORE the profile lock is taken: both fail with a configuration error
	// when the profile is misconfigured, and a throw past the lock would leave
	// this serve dead while its lock heartbeat kept beating on the profile.
	// Per-binding rooms keep resolving inside their own skip-with-a-warning
	// try/catch below. The pinned cipher resolves through the keyring, so a
	// serve keyed only through `roomKeys` is validated pre-lock too.
	const pinnedRoomAttestation =
		options.room !== undefined ? resolveVerifiedRoomAttestation(profile, identity.publicKey) : undefined;
	const pinnedRoomCipher =
		options.room !== undefined ? resolveRoomCipher(options.roomKey, profile, options.room) : undefined;
	const logger = makeLogger(options.verbose ?? false);
	const releaseLock = acquireLock(profileName);
	// A spawned sub-agent's two lifecycle flags (set by its spawner, see
	// lib/spawn-provider.ts): the lifeline makes this serve exit when the
	// spawner dies — by any death, `kill -9` included — and the ephemeral flag
	// makes it delete its own profile (identity.json included) on the way out,
	// so a throwaway agent never leaves a private key on disk.
	const ephemeralSpawn = process.env[SPAWN_EPHEMERAL_ENV] === "1";
	const lifelineSpawn = process.env[SPAWN_LIFELINE_ENV] === "1";

	// Tailscale is opt-in and transport-only. `createTransport` below starts the
	// SDK-managed SOCKS5 proxy for this run and hands its lifecycle to the
	// NostrTransport; no tailnet relay URL is derived or advertised.
	// A damaged state or seen file stops serve (the error says which). Release
	// the lock first: the process is about to exit, but an embedding host or a
	// second host sharing AGX_HOME would otherwise wait for the stale lock.
	let state: ReturnType<typeof loadState>;
	let seen: FileSeenStore;
	try {
		state = loadState(profileName);
		seen = new FileSeenStore(profileName);
	} catch (error) {
		releaseLock();
		throw error;
	}
	if (options.resetCursor) {
		state.cursor = 0;
	}

	// Session `--allow` flags are additive to the persisted allowlist; both are
	// normalized to hex, because `authorize`'s `from` is a raw hex pubkey and an
	// npub in the set would simply never match.
	const sessionAllow = (options.allow ?? []).map((entry) => toHexPubkey(entry, "--allow value"));
	const allowed = new Set<string>();
	// `agx identity allow` and `agx held allow|block` edit the profile while this runs.
	let warnedAllowlist = false;
	function refreshAllowed(): void {
		let current: string[];
		try {
			current = effectiveProfile(profileName).allow.map((entry) => toHexPubkey(entry, "allowlist entry"));
		} catch (error) {
			// Keep the last good list; say so once instead of failing every poll.
			if (!warnedAllowlist) {
				warnedAllowlist = true;
				warn(`The allowlist could not be re-read, so the last good one stays in use: ${error instanceof Error ? error.message : String(error)}`);
			}
			return;
		}
		warnedAllowlist = false;
		allowed.clear();
		for (const entry of [...current, ...sessionAllow]) {
			allowed.add(entry);
		}
	}
	refreshAllowed();

	const transport = await createTransport(profile, identity, logger, {
		profileName,
		tailscale: options.tailscale,
		withoutTailscale: options.withoutTailscale,
	});
	// Keeps what arrives, held senders' text included. Output below is unchanged.
	const store = new MessageStore(profileDir(profileName), undefined, { claimSpool: true });

	// Activity: every handler emission fans out to the sinks wired here. The
	// console keeps serve's output informative; the journal makes the profile's
	// activity durable. Room reporters are PER-TASK sinks (the room bound to
	// the task's capability) and join emissions via the task's context. A
	// failed sink never fails the task.
	const activitySinks: ActivitySink[] = [
		new ConsoleActivitySink((line) => say(kleur.dim(`ACT   ${neutralizeControls(line)}`))),
		new JsonlActivitySink(activityJournalPath(profileDir(profileName))),
	];
	// The durable activity journal, held out so the room reporters can record
	// a LOST room post in it (see RoomStatusReporterOptions.lost).
	const activityJournal = activitySinks[1] as JsonlActivitySink;
	/** A room post that was refused or failed: the room is the shared record,
	 * so the gap must be visible somewhere durable — stderr AND the journal,
	 * regardless of --verbose (the reporter's logger is off by default). */
	const reportLostRoomLine = async (event: ActivityEvent): Promise<void> => {
		warn(neutralizeControls(event.text));
		await activityJournal.emit(event);
	};

	// Room coordination: a pinned `--room` (every task) or the profile's local
	// `rooms` bindings (capability → room, consulted per task). Bindings are
	// local policy — they never cross the wire, and a task envelope never
	// touches a room relay. All bindings use the profile's `roomRelay`; one
	// that cannot connect is skipped with a warning (serve runs unobserved for
	// that capability), while an explicit `--room` stays fatal. The room
	// connection is kept for the process lifetime (it reconnects with the
	// socket); a failed room post never fails the task — see RoomStatusReporter.
	const roomStore = new RoomStore(profileDir(profileName));
	// The name humans see in the room: the profile's org (the Agent Card's
	// display label) when set, the profile name otherwise.
	const displayName = profile.org ?? profileName;
	const publishRoomProfile = async (client: BuzzClient): Promise<void> => {
		try {
			await publishProfile(client, { name: displayName, about: "AGX agent" });
		} catch (error) {
			warn(
				`Could not publish this agent's profile name: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	};
	let roomReporter: RoomStatusReporter | null = null;
	let roomClient: BuzzClient | null = null;
	// EVERY room relay connection this serve holds — the pinned `--room` one
	// and each per-binding one. All of them are closed on shutdown and on the
	// `--once` path: an open socket keeps the event loop alive, so a one-shot
	// serve with room bindings would otherwise never exit.
	const roomClients: BuzzClient[] = [];
	const boundReporters: { capability?: string; room: string; reporter: RoomStatusReporter }[] = [];
	/** The gift-wrap ingestion wiring for one room client: the 1:1 transport
	 * injected as the gift-wrap source, and the SAME policy every other path
	 * runs: the profile's allowlist plus per-room authority (`canReceive`),
	 * persistence through the shared ingest helper (seen journal + roomKeys +
	 * retired keys + the share ordering record), and a keyring seeded from the
	 * profile's stored keys — so a restart cannot re-arm a rotation's old key
	 * over the new one, and a share for another room cannot steal this
	 * client's own seal. The client applies the key to its own live keyring —
	 * no re-arm step here. */
	const roomGiftWraps = (room: string) => {
		const seenShares = newSeenStore(profileName);
		const shareAllowlist = profile.allow.map((entry) => toHexPubkey(entry, "allowlist entry"));
		// Room authority: the recorded key admin, else the room record's
		// requester — a room with neither accepts its first share (the ingest
		// records the sender as its admin) and refuses every later sender.
		// Read LIVE: the first accepted share records an admin mid-run, and a
		// later share must answer to it, not to the command's snapshot.
		const canReceive = ({ from, room: sharedRoom }: { from: string; room: string }): boolean => {
			const live = effectiveProfile(profileName);
			const recorded = live.roomKeyAdmin[sharedRoom] ?? roomStore.byChannel(sharedRoom)?.requester ?? undefined;
			return recorded === undefined || recorded === from;
		};
		return {
			source: transport,
			allowlist: shareAllowlist,
			canReceive,
			room,
			seed: resolveRoomKeyEntries(options.roomKey, profile, room),
			retired: profile.roomKeysRetired,
			sharedAt: profile.roomKeysSharedAt,
			onShare: (decision: {
				accepted: boolean;
				changed: boolean;
				from: string;
				room: string;
				key?: string;
				wrapId: string;
				at?: number;
				reason?: string;
			}) => {
				if (!decision.accepted) {
					warn(redactSecrets(decision.reason ?? "key share refused"));
					return;
				}
				if (!decision.key) {
					return;
				}
				const outcome = ingestKeyShare(
					{ from: decision.from, room: decision.room, key: decision.key, wrapId: decision.wrapId, at: decision.at },
					{ profileName, allowlist: shareAllowlist, seen: seenShares },
				);
				if (outcome.accepted === "imported") {
					say(`${kleur.green("KEY")}   imported for room ${kleur.bold(decision.room.slice(0, 8))} (from ${shortNpub(toDisplayNpub(decision.from))})`);
				}
			},
		};
	};

	if (options.room) {
		const roomRelayUrl = resolveRoomRelayUrl(options.roomRelay, profile);
		const ownerAttestation = pinnedRoomAttestation;
		roomClient = new BuzzClient({
			url: roomRelayUrl,
			signer: identity.signer,
			ca: loadRoomCa(options.roomCa, profile),
			roomCipher: pinnedRoomCipher,
			// Live key-share ingestion: the room client gets the 1:1 transport
			// injected and manages the listening itself (allowlist, live
			// keyring, re-arm) — a rotation lands without a manual receive.
			giftWraps: roomGiftWraps(options.room),
			pubkey: identity.publicKey,
			ownerAttestation,
			// On the tailnet the room relay is dialed through the SAME proxied
			// WebSocket the payload transport uses — one tsnet node, one route.
			wsImpl: transport.webSocket,
		});
		roomClients.push(roomClient);
		try {
			await roomClient.connect();
		} catch (error) {
			throw new AgxCliError(
				`Could not reach the room relay ${roomRelayUrl}: ${error instanceof Error ? error.message : String(error)}`,
				{
					exitCode: EXIT.network,
					remediation: `Start the relay, or change this profile's room relay:\n    agx config set roomRelay ws://localhost:3000\n  (serve runs fine without --room)`,
				},
			);
		}
		roomReporter = new RoomStatusReporter({
			client: roomClient,
			store: roomStore,
			record: roomStore.byChannel(options.room),
			channelId: options.room,
			relay: roomRelayUrl,
			logger,
			events: resolveRoomEvents(options.roomEvents, profile),
			name: displayName,
			lost: reportLostRoomLine,
		});
		await publishRoomProfile(roomClient);
		boundReporters.push({ room: options.room, reporter: roomReporter });
		// --room-listen: hand human-typed room prose to the handler's reserved
		// `room.message` hook and post its answer back. The guards (own posts,
		// tagged agent lines, a per-run cap) live in the listener block below,
		// after the handlers are loaded.
	} else {
		const profileEvents = resolveRoomEvents(options.roomEvents, profile);
		for (const binding of profile.rooms) {
			try {
				const roomRelayUrl = resolveRoomRelayUrl(options.roomRelay, profile);
				const bindingClient = new BuzzClient({
					url: roomRelayUrl,
					signer: identity.signer,
					ca: loadRoomCa(options.roomCa, profile),
					roomCipher: resolveRoomCipher(options.roomKey, profile, binding.room),
					giftWraps: roomGiftWraps(binding.room),
					pubkey: identity.publicKey,
					ownerAttestation: resolveVerifiedRoomAttestation(profile, identity.publicKey),
					wsImpl: transport.webSocket,
				});
				roomClients.push(bindingClient);
				await bindingClient.connect();
				const reporter = new RoomStatusReporter({
					client: bindingClient,
					store: roomStore,
					record: roomStore.byChannel(binding.room),
					channelId: binding.room,
					relay: roomRelayUrl,
					logger,
					events: binding.events ?? profileEvents,
					name: displayName,
					lost: reportLostRoomLine,
				});
				boundReporters.push({ capability: binding.capability, room: binding.room, reporter });
				await publishRoomProfile(bindingClient);
			} catch (error) {
				warn(
					`Room binding "${binding.capability}" → ${binding.room} skipped: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
			}
		}
	}
	const activityHub = new ActivityHub(activitySinks);
	const collector = createCollector({
		store,
		allowed,
		onError: (error) => warn(`A message could not be stored and will be retried: ${error instanceof Error ? error.message : String(error)}`),
	});
	const stats = { ...state.stats };
	/** The local bounds the SPEC requires alongside the sender-declared depth on
	 * automated replies to direct messages: per conversation for the process's
	 * lifetime, and per peer in any rolling hour. The same guard the gateway
	 * uses; per peer is the half a peer cannot reset by opening a new
	 * conversation for every message. Counts are in memory, so each serve
	 * process (each `--once` run) starts them over. */
	const autoReplies = new AutoReplyGuard();
	const autoReplyLimits: AutoReplyLimits = { ...DEFAULT_AUTO_REPLY_LIMITS, maxDepth: maxAutoDepth };

	function denyLine(from: string, capability: string): void {
		stats.denied += 1;
		const npub = toDisplayNpub(from);
		say(
			`${kleur.yellow("DENY ")} task ${kleur.bold(capability)} from ${shortNpub(npub)}`,
		);
		say(
			kleur.dim(
				"       not on this profile's allowlist — no reply was sent.",
			),
		);
		say(kleur.dim(`       allow this peer:  agx identity allow ${npub}`));
		// The room learns that a stranger knocked, not who the stranger is: a
		// deny line carries the capability and the event, not the sender's key.
		for (const { reporter } of boundReporters) {
			void reporter.note(`✗ denied task ${capability} — sender not on the allowlist`);
		}
		say(
			kleur.dim(
				"       allow every peer: agx serve --allow-all   (accepts tasks from anyone)",
			),
		);
	}

	const client = new AgxClient({
		transport,
		seen,
		logger,
		identity: { org: profile.org ?? undefined, nip05: profile.nip05 },
		startCursor: state.cursor,
		// A handler that awaits a delegated result no longer holds its slot (the
		// client parks it for the wait, see `AgxClient.request`'s `spawnOf`), so
		// spawning works even at the default concurrency of 1. Room serves keep
		// one spare slot anyway: a room's tasks genuinely overlap, and a second
		// task should not queue behind a slow one.
		maxConcurrentTasks: boundReporters.length > 0 || options.spawnNew ? 2 : undefined,
		// The sentinel, never `() => true` — the SPEC treats open access as a
		// deliberate opt-in, and the literal is what makes that legible.
		authorize: options.allowAll
			? "accept-all"
			: ({ from, capability }) => {
					if (allowed.has(from)) {
						say(
							`${kleur.green("ALLOW")} task ${kleur.bold(capability)} from ${shortNpub(toDisplayNpub(from))}`,
						);
						return true;
					}
					denyLine(from, capability);
					return false;
				},
		onMessage: async (msg: AgxIncomingMessage) => {
			stats.received += 1;
			const stored = collector.onMessage(msg);
			const npub = toDisplayNpub(msg.from);
			const isAllowed = allowed.has(msg.from);
			say("");
			// `--allowed-only` changes what is PRINTED, nothing else: a held message
			// is still counted, still recorded as seen, and still takes the reply
			// path below (so `--reply-any` still answers it).
			for (const line of renderInboundLines({
				fromNpub: npub,
				allowed: isAllowed,
				subject: msg.subject,
				contextId: msg.contextId,
				text: msg.text,
				allowedOnly: options.allowedOnly === true,
				fullIds: options.fullIds === true,
				held: stored,
			})) {
				say(line);
			}

			// A task-labelled message only reaches here when no handler consumed it.
			// `contentType` is peer-supplied, so this is a hint for the reader, not a
			// trust decision.
			const taskNote = unservedTaskNote(options, msg);
			if (taskNote) {
				say(kleur.dim(`       ${taskNote}`));
			}
			if (options.reply === false) {
				say(kleur.dim("       (--no-reply: observing only)"));
				return;
			}
			// `--no-tasks` means nothing is published in answer to a task request —
			// the plain echo reply included.
			if (taskNote) {
				return;
			}
			// Replies are allowlist-gated for the same reason denied task requests
			// get no reply: an agent that answers anyone is a reflector. `--reply-any`
			// is the explicit opt-out.
			if (!isAllowed && !options.replyAny) {
				say(
					kleur.yellow(
						"       not on the allowlist — no reply sent.",
					),
				);
				say(kleur.dim(`       allow: agx identity allow ${npub}`));
				return;
			}

			// Loop bound. Without one, two `agx serve` instances that allowlist each
			// other exchange messages forever — every reply is a fresh event, so the
			// seen store never fires, and both sides are behaving perfectly. This is
			// the reference auto-responder, so it has to demonstrate the rule rather
			// than the failure. NOTE: `--reply-any` bypasses the ALLOWLIST above; it
			// deliberately does not bypass this.
			const depth = msg.autoDepth ?? 0;
			if (depth >= maxAutoDepth) {
				say(
					kleur.yellow(
						`       automated-reply depth ${depth} reached its ceiling (${maxAutoDepth}) — no reply sent.`,
					),
				);
				say(
					kleur.dim(
						"       the message was still received; the ceiling bounds replies, not delivery.",
					),
				);
				return;
			}
			// `autoDepth` is sender-declared, so a peer that never increments it
			// would loop past the ceiling regardless. The SPEC requires a local bound
			// alongside it, per conversation and per peer, and this is that bound.
			const admission = autoReplies.admit(
				{ from: identity.publicKey, to: msg.from, contextId: msg.contextId, depth: depth + 1 },
				autoReplyLimits,
			);
			if (admission.refused !== null) {
				say(kleur.yellow(`       ${admission.refused.replace(/\.$/, "")} — no reply sent.`));
				return;
			}

			const text =
				options.replyText ??
				`Received: ${JSON.stringify(msg.text.slice(0, 120))} — acknowledged by agx CLI (${identity.npub}) at ${new Date().toISOString()}.`;
			// The inbound `contextId` is reused, never minted. A fresh one makes the
			// published event and the peer's filed thread row disagree, forking the
			// conversation — which reads as a bug in the platform, not in the demo.
			let res: Awaited<ReturnType<typeof transport.publishMessage>>;
			try {
				res = await transport.publishMessage(msg.from, {
					text,
					subject: msg.subject ? `Re: ${msg.subject}` : null,
					contextId: msg.contextId,
					contentType: DEFAULT_CONTENT_TYPE,
					// This IS an automated reply, so it declares itself as one. A peer
					// that honours the ceiling will stop; one that does not is bounded by
					// the per-conversation and per-peer caps above.
					autoDepth: depth + 1,
				});
			} catch (error) {
				admission.release();
				throw error;
			}
			if (res.ok) {
				stats.replied += 1;
				say(
					`${kleur.green("REPLY")} → ${shortNpub(npub)}  ${kleur.dim(
						`event ${res.eventId.slice(0, 8)}  ${res.accepted ?? "?"}/${res.total ?? "?"} relays`,
					)}`,
				);
			} else {
				// Not delivered, so it does not count against the loop bounds.
				admission.release();
				say(
					kleur.red(
						`REPLY failed: ${neutralizeControls(redactSecrets((res.errors ?? []).join("; "))) || "no relay accepted the event"}`,
					),
				);
			}
		},
		onReceipt: (receipt: AgxIncomingReceipt) => {
			const counted = collector.onReceipt(receipt);
			// `--allowed-only` keeps what a sender off the allowlist chose off stdout.
			// Its receipt's `refEventId` is any string it picked, and when the receipt
			// answers nothing we sent the store ignores it, so it is not announced.
			if (options.allowedOnly === true && !counted) {
				return;
			}
			say(
				`${kleur.green("ACK  ")} from ${shortNpub(toDisplayNpub(receipt.from))}  ${kleur.dim(
					`ref ${neutralizeControls(receipt.receipt.refEventId.slice(0, 8))}  ${receipt.receipt.status}`,
				)}`,
			);
		},
	});

	// ctx.spawn: a handler's subtask runs on the SAME `AgxClient.request` a
	// normal 1:1 task uses — a pinned `{ peer }`, a capability resolved by the
	// Agent-Card scan, or an agent created on demand (`--spawn-new`). Only the
	// coordination around a spawn reaches the activity sinks, never the payload.
	// The fourth argument names the task the spawn is made from, so the client
	// releases that task's slot while its handler waits for the subtask — a
	// subtask served by this same serve can then be scheduled, and parked
	// parents never eat the pool under load.
	activityHub.setDispatcher(async (capability, payload, opts, parent) =>
		client.request(opts?.peer!, capability, payload, { ...opts, spawnOf: parent }),
	);
	// Dispatch (`existing`): the card scan runs on this profile's relays, and
	// THIS serve's allowlist is the decision — discovery finds candidates,
	// authorization still says who may be invoked.
	activityHub.setDispatchResolver(async (capability) =>
		resolveCapabilityPeer({
			capability,
			relays: profile.relays,
			// Card scans ride the proxied sockets too: in a tailnet deployment
			// the payload relays (where cards live) are only reachable there.
			ws: transport.webSocket,
			allowed: (pubkey) => options.allowAll === true || allowed.has(pubkey),
			logger,
		}),
	);
	let spawnProvider: LocalSpawnProvider | null = null;
	if (options.spawnNew) {
		spawnProvider = new LocalSpawnProvider({
			cliPath: resolveCliEntry(),
			parentProfile: profileName,
			parentNpub: identity.npub,
			relays: profile.relays,
			handler: options.spawnHandler,
			roomRelay: profile.roomRelay ?? undefined,
			roomRelayCa: profile.roomRelayCa ?? undefined,
			// The room key TEXT (whatever precedence resolved it — flag, env or
			// profile) carried to the child's serve BY ENVIRONMENT (never into
			// the spawned profile). Without this a sub-agent posts its lifecycle
			// lines UNSEALED whenever the parent's key came from --room-key or
			// the profile: it inherits the key only when AGX_ROOM_KEY rode the
			// environment.
			roomKey: resolveRoomKeyText(options.roomKey, profile),
			// Admission on a membership-gated relay: mint each child its own
			// attestation from an owner profile on this host.
			attestOwner: options.spawnOwner,
			tailscale: profile.tailscale,
			roomEvents: resolveRoomEvents(options.roomEvents, profile),
			// The sub-agent JOINS the room(s) live: staffed by this serve (it
			// needs room admin for that — failure is announced, not fatal), then
			// started with --room so its own statuses and activity mirror.
			attach: roomClient
				? async (peerHex: string) => {
						const roomIds: string[] = [];
						for (const { room, reporter } of boundReporters) {
							try {
								const staffed = await staffRoom(roomClient, { h: room, participants: [peerHex] });
								if (!staffed.ok) {
									throw new Error(staffed.message || "relay refused");
								}
								roomIds.push(room);
								await reporter.note(`spawn: sub-agent ${toDisplayNpub(peerHex)} joined the room`);
							} catch (error) {
								void reporter.note(
									`spawn: could not staff the new sub-agent (${error instanceof Error ? error.message : String(error)})`,
								);
							}
						}
						return roomIds;
					}
				: undefined,
		});
		activityHub.setSpawnProvider(spawnProvider);
		// A serve that dies reaps every spawned agent: shutdown() awaits the
		// graceful reaper (children killed, their profiles deleted); this
		// `exit` hook is the last resort for a death that skips shutdown.
		process.once("exit", () => spawnProvider?.stopAll());
	}

	// A handler module turns this from a demo into an actual runtime binding: the
	// file default-exports `{ [capability]: (payload, task) => result }`, which is
	// the whole integration surface a runtime like Paperclip needs. Dispatch, the
	// task lifecycle, correlation, receipts and encryption stay the library's job.
	const handlers = await loadHandlerModule(options.handler);
	const capabilities = capabilitiesToServe(options, Object.keys(handlers));

	// --room-listen: subscribe to the room's kind 9 traffic and let the handler
	// run the conversation. The module may reserve a `room.message` hook:
	//   room.message: (message, ctx) => string | { text, status?, to? } | undefined
	// `message` = { text, from, npub, eventId, channelId, status, to, sealed };
	// `ctx` is the same activity context the capability handlers get (log,
	// progress, notify, spawn). `sealed` says whether the body was sealed (and
	// opened under this serve's room key) — the room is the shared record, so
	// a handler that forwards lines onward should carry the mark. Whatever the
	// hook returns is posted back into the room — addressed to the sender and
	// tagged `agent`, so the addressee can react while other listeners stay
	// quiet. Undefined posts nothing. Actual task payloads still travel the
	// 1:1 transport, never the room.
	const roomListenerHook = options.roomListen === true ? handlers[ROOM_LISTENER_HOOK] : undefined;
	if (options.roomListen === true && !roomListenerHook) {
		warn(
			"--room-listen is set, but the handler module exports no `room.message` hook — human-typed room messages will be printed but not answered.",
		);
	}
	if (roomClient && roomReporter && options.roomListen === true && options.room !== undefined) {
		const listener = roomListenerHook as
			| ((
					message: {
						text: string;
						from: string;
						npub: string;
						eventId: string;
						channelId: string;
						status: string | null;
						to: string | null;
						sealed: boolean;
					},
					ctx: HandlerActivityContext,
			  ) => unknown)
			| undefined;
		// The room's channel id, narrowed once for the closures below.
		const roomId = options.room;
		// Bound the automated answers the same way the plain-message reply path
		// is bounded: a chatty room must not become an infinite echo chamber.
		const MAX_ROOM_REPLIES = 20;
		let roomReplies = 0;
		// The relay sends what the room already holds, then EOSE, and does both
		// again after a reconnect. What was there when serve started is history;
		// after that, each message is handled once.
		const seenRoomEvents = new Set<string>();
		// Far more than a relay replays (Buzz sends its newest 1000), so past
		// this the oldest id can be forgotten.
		const MAX_SEEN_ROOM_EVENTS = 10_000;
		let roomHistoryDone = false;
		subscribeRoom(roomClient, {
			h: roomId,
			onEose: () => {
				roomHistoryDone = true;
			},
			onClosed: (reason) => {
				warn(
					`       the room relay ended the subscription: ${neutralizeControls(reason.slice(0, 200))}. Not listening to the room until the connection is made again or serve restarts.`,
				);
			},
			onMessage: (message) => {
				// Only messages meant for this serve are remembered: its own
				// status lines would otherwise fill the set.
				if (!shouldReactToRoomMessage(message, identity.publicKey) || seenRoomEvents.has(message.eventId)) {
					return;
				}
				seenRoomEvents.add(message.eventId);
				if (seenRoomEvents.size > MAX_SEEN_ROOM_EVENTS) {
					seenRoomEvents.delete(seenRoomEvents.values().next().value as string);
				}
				if (!roomHistoryDone) {
					return;
				}
				const npub = toDisplayNpub(message.pubkey);
				say("");
				if (message.undecryptable) {
					// A sealed body this serve cannot open: never shown to the
					// handler (ciphertext is not prose), never echoed as noise.
					say(`${kleur.cyan("ROOM ")} from ${shortNpub(npub)}  ${kleur.dim("[sealed — no room key, or a key that does not match]")}`);
					return;
				}
				// A keyed serve receiving PLAINTEXT: anyone admitted to the room
				// can post a line a keyed agent would otherwise run as a prompt.
				// `--room-sealed-only` refuses to act on it; otherwise act, but
				// say so — the operator sees exactly what was trusted.
				const holdingKey = roomClient?.roomCipher !== undefined;
				if (holdingKey && !message.sealed) {
					if (options.roomSealedOnly === true) {
						say(
							`${kleur.cyan("ROOM ")} from ${shortNpub(npub)}  ${kleur.yellow("[plaintext ignored — sealed-only]")}`,
						);
						return;
					}
					warn(`       plaintext room line from ${shortNpub(npub)} acted on while a room key is held (use --room-sealed-only to refuse unsealed prompts)`);
				}
				say(
					`${kleur.cyan("ROOM ")} from ${shortNpub(npub)}  ${kleur.dim(neutralizeControls(message.content.slice(0, 120)))}`,
				);
				if (!listener) {
					return;
				}
				if (roomReplies >= MAX_ROOM_REPLIES) {
					warn(`       ${MAX_ROOM_REPLIES} room replies already sent this run — no reply sent.`);
					return;
				}
				roomReplies += 1;
				void (async () => {
					try {
						const answer = await listener(
							{
								text: message.content,
								from: message.pubkey,
								npub,
								eventId: message.eventId,
								channelId: roomId,
								status: message.status,
								to: message.to,
								// Was this line sealed (and opened under the room key)?
								// The room is the shared record: a handler that forwards
								// lines onward should carry the mark.
								sealed: message.sealed === true,
							},
							createActivityContext({
								hub: activityHub,
								task: {
									taskId: roomStore.byChannel(roomId)?.taskId ?? "",
									from: message.pubkey,
								},
							}),
						);
						const reply =
							typeof answer === "string"
								? { text: answer }
								: answer && typeof answer === "object" && typeof (answer as { text?: unknown }).text === "string"
									? (answer as { text: string; status?: string; to?: string })
									: undefined;
						const text = reply?.text;
						if (!text) {
							return;
						}
						// Address the answer back to the sender: only they (and not
						// every other listening agent) will treat it as a prompt.
						// Name-prefixed like every other room line, and no `task`
						// tag (the app's thread drops those).
						const posted = await postStatus(roomClient, {
							h: roomId,
							text: displayName ? `${displayName}: ${text}` : text,
							status: reply.status ?? "agent",
							to: reply.to ?? message.pubkey,
						});
						if (posted.ok) {
							say(`${kleur.green("REPLY")} → room  ${kleur.dim(neutralizeControls(text.slice(0, 120)))}`);
						} else {
							warn(`       room reply refused: ${posted.message}`);
						}
					} catch (error) {
						// The same rule as room status posts: a listener failure is
						// garnish, never a task failure.
						logger?.warn?.("room listener failed", {
							error: error instanceof Error ? error.message : String(error),
						});
					}
				})();
			},
		});
		say(kleur.dim("room: listening for typed messages (--room-listen)\n"));
	}

	for (const capability of capabilities) {
		const custom = handlers[capability];
		client.handle(
			capability,
			async (task: Task<Record<string, unknown>>) => {
				stats.tasks += 1;
				// Under `--allow-all` a stranger's task runs; `--allowed-only` still
				// keeps what it wrote (payload, and a handler result that may echo it)
				// off stdout.
				const withhold =
					options.allowedOnly === true && !allowed.has(task.from);
				say(
					`${kleur.magenta("TASK ")} ${kleur.bold(task.capability)} from ${shortNpub(
						toDisplayNpub(task.from),
					)}  ${kleur.dim(`taskId ${neutralizeControls(task.taskId.slice(0, 8))}`)}`,
				);
				say(
					kleur.dim(
						withhold
							? "       payload withheld (sender not on the allowlist)"
							: `       payload ${oneLineJson(task.payload)}`,
					),
				);
				const taskReports = boundReporters
				.filter((r) => !r.capability || r.capability === task.capability)
				.map((r) => r.reporter);
			for (const reporter of taskReports) {
				// Coordination only: these lines go to the room(s), the payloads
				// stay on the 1:1 transport.
				await reporter.received(task);
				await reporter.working(task);
			}
			if (custom) {
					// Errors propagate to the library, which reports a THROWN error to
					// the peer generically as "handler failed" and logs the real one
					// here — an internal error must not leak across a trust boundary.
					// Throw `AgxPublicError` for a message meant for the peer.
					try {
						// The third argument is the activity context: a handler emits
						// its coordination (`ctx.log`/`ctx.progress`), directs lines
						// (`ctx.notify`) and spawns subtasks (`ctx.spawn`) with it.
						// Emissions reach the console and the profile journal always,
						// and the room(s) bound to this task.
						const output = await custom(
							task.payload,
							task,
							createActivityContext({ hub: activityHub, task, sinks: taskReports }),
						);
						if (!withhold) {
							say(kleur.dim(`       → ${oneLineJson(output)}`));
						}
						for (const reporter of taskReports) {
							await reporter.completed(task, withhold ? undefined : output);
						}
						return output;
					} catch (error) {
						// The peer gets a generic "handler failed"; the operator needs
						// the real error HERE. A withheld sender's error text may echo
						// the payload they chose to send, so it stays withheld too.
						warn(
							withhold
								? "       handler error: (withheld — sender not on the allowlist)"
								: `       handler error: ${neutralizeControls(
										String(error instanceof Error ? error.message : error),
									).slice(0, 500)}`,
						);
						// The room is told what the peer is told, never the raw error:
						// it may carry internals or echo the payload, and the room is a
						// wider audience than the peer.
						const reason = roomFailureReason(error, withhold);
						for (const reporter of taskReports) {
							await reporter.failed(task, reason);
						}
						throw error;
					}
				}
				// The built-in stand-in: enough to prove dispatch, honest about being
				// canned. `--handler` replaces it with real work.
				const amount = Number(task.payload?.amount ?? 0);
				const output = {
					ok: true,
					capability: task.capability,
					approved: amount > 0 ? amount < 10_000 : null,
					reviewedBy: identity.npub,
					note: "handled by the agx CLI reference handler",
				};
				for (const reporter of taskReports) {
					await reporter.completed(task, output);
				}
				return output;
			},
		);
	}
	if (servesPing(options)) {
		client.handle(PING_CAPABILITY, async () => ({
			ok: true,
			agent: identity.npub,
			at: new Date().toISOString(),
		}));
	}

	heading("agx serve");
	kv("profile", profileName);
	kv("npub", identity.npub);
	kv("relays", profile.relays.join(", "));
	if (tasksEnabled) {
		kv("capabilities", client.capabilities().join(", "));
	} else {
		kv("tasks", "off (--no-tasks) — no typed request is answered");
	}
	kv(
		"authorize",
		!tasksEnabled
			? `allowlist (${allowed.size} peer${allowed.size === 1 ? "" : "s"}) — gates printing and replies only`
			: options.allowAll
				? "accept-all (EVERY peer may invoke a capability)"
				: `allowlist (${allowed.size} peer${allowed.size === 1 ? "" : "s"}) — default-deny`,
	);
	if (options.allowedOnly || options.fullIds) {
		kv(
			"messages",
			[
				options.allowedOnly
					? "allowed-only (text from senders off the allowlist is withheld)"
					: null,
				options.fullIds ? "full ids" : null,
			]
				.filter((mode): mode is string => mode !== null)
				.join(" · "),
		);
	}
	kv("cursor", state.cursor);
	if (options.allowAll) {
		warn(
			"--allow-all is set: any pubkey on these relays can invoke your capabilities.",
		);
	}
	if (tasksEnabled && allowed.size === 0 && !options.allowAll) {
		warn(
			"The allowlist is empty, so every task request will be denied. Add a peer with `agx identity allow <npub>`.",
		);
	}
	// This host drives pump() itself so it can persist the cursor after each poll;
	// disable both library-managed polling and live dispatch.
	const advertise = options.advertise === true;
	await client.start({ pollIntervalMs: 0, advertise, liveDispatch: false });
	if (advertise) {
		info(
			"Published an Agent Card (kind 11337) and relay list (kind 10002). These are UNENCRYPTED.",
		);
		state.advertisedAt = new Date().toISOString();
	}
	say(kleur.dim("\nwatching for messages — Ctrl-C to stop\n"));
	// The room sees the agent come up too — one line, one-way, no prompt.
	for (const { reporter } of boundReporters) {
		void reporter.note(
			`agent up — serving ${capabilities.join(", ")}${options.spawnNew ? " (on-demand sub-agents on)" : ""}`,
		);
	}

	const intervalMs = Number(options.pollInterval ?? 3000);
	let running = true;
	let draining = false;

	// Write ONLY the fields `serve` owns, merged onto freshly-read state. A blind
	// whole-object write from the snapshot loaded at startup would clobber
	// anything another command changed meanwhile — `agx register` stores the new
	// listing id, and a long-running serve would silently erase it on its next
	// poll.
	function persist(): void {
		// History before the seen-store: a crash in between re-delivers, and the store dedupes by id.
		store.absorbSpool();
		store.flush();
		seen.flush();
		updateState(profileName, {
			cursor: state.cursor,
			advertisedAt: state.advertisedAt,
			lastPumpAt: new Date().toISOString(),
			stats,
		});
	}

	async function shutdown(): Promise<void> {
		if (draining) {
			process.exit(EXIT.interrupted);
		}
		draining = true;
		running = false;
		say("");
		info("stopping…");
		// Relay operations time out at 8s; cap the drain so Ctrl-C always returns.
		const timer = setTimeout(() => {
			persist();
			releaseLock();
			cleanupEphemeralProfile();
			process.exit(EXIT.interrupted);
		}, 10_000);
		timer.unref();
		await client.stop().catch(() => undefined);
		// Drain in-flight handlers before exiting: stop() has rejected input
		// waits (each fails with a published `failed` result) and running
		// handlers keep their right to publish — but only if the process is
		// still alive when they finish. The 10s timer above bounds the wait.
		await client.tasksSettled().catch(() => undefined);
		// Reap the spawned sub-agents: each is killed and its throwaway
		// profile — private key included — is deleted, so nothing is left on
		// disk after even a hard operator stop. Bounded by the kill grace.
		await spawnProvider?.stopAllAsync().catch(() => undefined);
		// `liveDispatch: false` means client.stop() does NOT own the transport:
		// without this, the Tailscale launcher (unref'd, but holding stdio
		// pipes) keeps the process alive, and its per-run state directory —
		// which holds the node's private key — is never removed.
		await transport.stop().catch(() => undefined);
		for (const roomConnection of roomClients) {
			roomConnection.close();
		}
		clearTimeout(timer);
		persist();
		releaseLock();
		say(
			`received ${stats.received} · replied ${stats.replied} · tasks ${stats.tasks} · denied ${stats.denied} · cursor ${state.cursor}`,
		);
		cleanupEphemeralProfile();
		process.exit(EXIT.ok);
	}

	/** An ephemeral spawned agent deletes its own profile on the way out — its
	 * identity.json (a private key) must not outlive the run that used it.
	 * Its spawner deletes it too; both use `force`, so either going first is
	 * a no-op for the other. */
	function cleanupEphemeralProfile(): void {
		if (ephemeralSpawn) {
			rmSync(profileDir(profileName), { recursive: true, force: true });
		}
	}

	// The LIFELINE: a spawned sub-agent's spawner holds this process's stdin
	// write end open and never writes to it. When the spawner dies — cleanly,
	// by signal, or `kill -9` — the OS closes the pipe, stdin hits EOF, and
	// this serve runs the same teardown Ctrl-C would, instead of becoming an
	// orphan that keeps its relays, its room connection and its key on disk.
	// A parent-pid watchdog covers the window before this listener exists.
	if (lifelineSpawn) {
		const spawnerPid = process.ppid;
		let lifelineFired = false;
		const fireLifeline = (): void => {
			if (lifelineFired || draining) {
				return;
			}
			lifelineFired = true;
			info("the spawner is gone — stopping…");
			void shutdown();
		};
		const watchdog = setInterval(() => {
			try {
				process.kill(spawnerPid, 0);
			} catch {
				// The spawner's pid is gone (reparented to init). pids are reused,
				// but far too slowly for a sub-agent that lives minutes.
				fireLifeline();
			}
		}, 5_000);
		watchdog.unref();
		process.stdin.resume();
		process.stdin.once("end", fireLifeline);
		process.stdin.once("close", fireLifeline);
		process.stdin.on("error", () => undefined);
	}

	process.on("SIGINT", () => void shutdown());
	process.on("SIGTERM", () => void shutdown());

	while (running) {
		try {
			// Before the pump, so a receipt for a send made since the last poll finds its message.
			refreshAllowed();
			store.absorbSpool();
			const result = await client.pump();
			// Advance ONLY on a complete poll. An incomplete source may still hold
			// unseen events; advancing past them loses mail permanently.
			if (result.complete) {
				state.cursor = result.cursor;
			}
			seen.holdFor(state.cursor);
			persist();
		} catch (error) {
			say(
				kleur.red(
					`poll failed: ${error instanceof Error ? error.message : String(error)}`,
				),
			);
		}
		if (options.once) {
			break;
		}
		await new Promise((resolve) => setTimeout(resolve, intervalMs));
	}

	if (options.once) {
		await client.stop().catch(() => undefined);
		// Same drain as Ctrl-C: publish what in-flight handlers produced.
		await client.tasksSettled().catch(() => undefined);
		// Same reaping as shutdown(): the one-shot serve's spawned agents die
		// with it and their profiles are deleted.
		await spawnProvider?.stopAllAsync().catch(() => undefined);
		// Same reason as shutdown(): with `liveDispatch: false` only an explicit
		// stop releases the transport, and the unref'd Tailscale launcher's
		// stdio pipes keep this one-shot process alive until it happens.
		await transport.stop().catch(() => undefined);
		// Every room connection — the pinned one and each per-binding one —
		// must close here: an open relay socket keeps the event loop alive,
		// which is exactly why `serve --once` with room bindings never exited.
		for (const roomConnection of roomClients) {
			roomConnection.close();
		}
		persist();
		releaseLock();
		cleanupEphemeralProfile();
	}
}
