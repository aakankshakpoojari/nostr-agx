/**
 * Shared cross-cutting setup for the Buzz demos: the bundled-tsnet Tailscale
 * mode, the tailnet payload relay, and NIP-OA owner attestation for relays
 * that gate connection-level writes.
 *
 * Every demo opts in per feature with env vars; nothing here is a default:
 *
 *   DEMO_TAILSCALE=1            both transports ride the tailnet through the
 *                               bundled tsnet SOCKS5 proxy. Needs a REUSABLE
 *                               auth key (DEMO_TS_AUTHKEY / TS_AUTHKEY /
 *                               AGX_TAILSCALE_AUTH_KEY) — several nodes enroll
 *                               during a run — plus DEMO_BUZZ_URL and
 *                               DEMO_RELAY_URL (a loopback ws://127.0.0.1:7447
 *                               is unreachable through tsnet: its 127.0.0.1 is
 *                               the node's own).
 *   DEMO_RELAY_URL=<url>        the 1:1 payload relay; local by default
 *                               (ws://127.0.0.1:7447, started by the demo).
 *   DEMO_ATTEST_OWNER=<profile> a RELAY MEMBER profile (in DEMO_ATTEST_HOME,
 *                               default ~/.agx) that owner-attests (NIP-OA)
 *                               every identity a demo mints — the relay admits
 *                               them through the owner's membership. Grants
 *                               are bounded by DEMO_ATTEST_TTL seconds
 *                               (default 24h) via created_at<… clauses.
 *   DEMO_ATTEST_HOME=<dir>      where the owner profile lives.
 *   DEMO_BUZZ_URL=<url>         required in tailscale and attested modes
 *                               (autodetection only probes localhost).
 *
 * The demos copy the attesting member's profile into their scratch AGX_HOME
 * (`ensureOwnerProfile`), mint per-identity attestations with `agx room
 * attest --owner` (`attestConditions`), and — in tailscale mode — start ONE
 * tsnet node for the script's own relay clients (`startScriptNode`) while
 * every `agx` child opts in per profile (`tailscale enable --no-up`) and
 * dials through its own node.
 */
import { cpSync, existsSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
const REPO = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const require2 = createRequire(import.meta.url);

export const AGX_RELAY_URL = "ws://127.0.0.1:7447";
/** The default port of the local AGX relay (the demos' payload transport). */
const AGX_RELAY_PORT_DEFAULT = 7447;

const TAILSCALE =
	process.env.DEMO_TAILSCALE === "1";
const TS_AUTH_KEY =
	process.env.DEMO_TS_AUTHKEY ??
	process.env.AGX_TAILSCALE_AUTH_KEY ??
	process.env.TS_AUTHKEY ??
	"";
const TS_HOSTNAME = process.env.DEMO_TS_HOSTNAME ?? "agx-demo";
const TS_STATE_DIR = process.env.DEMO_TS_STATE_DIR;
const PAYLOAD_RELAY_URL = process.env.DEMO_RELAY_URL ?? AGX_RELAY_URL;
const ATTEST_OWNER = process.env.DEMO_ATTEST_OWNER ?? "";
const ATTEST_HOME = resolve(process.env.DEMO_ATTEST_HOME ?? join(homedir(), ".agx"));
const ATTEST_TTL = Number(process.env.DEMO_ATTEST_TTL ?? 24 * 3600);

/** Fail fast with the bring-up hint the operator needs. */
function die(message: string, hint: string): never {
	console.error(`${message}\n${hint}`);
	process.exit(1);
}

if (TAILSCALE) {
	if (!TS_AUTH_KEY) {
		die(
			"DEMO_TAILSCALE=1 needs a Tailscale auth key: DEMO_TS_AUTHKEY=<tskey-auth-…> (or TS_AUTHKEY / AGX_TAILSCALE_AUTH_KEY).",
			"The key must be REUSABLE — several nodes enroll with it during a run.",
		);
	}
	if (!process.env.DEMO_BUZZ_URL) {
		die(
			"DEMO_TAILSCALE=1 needs the tailnet Buzz relay: DEMO_BUZZ_URL=wss://buzz.<tailnet>.ts.net.",
			"Autodetection only probes localhost, which tsnet nodes cannot reach.",
		);
	}
	if (PAYLOAD_RELAY_URL === AGX_RELAY_URL) {
		die(
			"DEMO_TAILSCALE=1 needs a tailnet payload relay: DEMO_RELAY_URL=wss://relay.<tailnet>.ts.net.",
			"A loopback ws://127.0.0.1:7447 is unreachable through the tsnet proxy (its 127.0.0.1 is the node's own).",
		);
	}
	// Every agx child inherits this (envFor spreads process.env): the CLI's
	// tsnet nodes resolve the key from the environment, so it never lands on
	// disk inside a scratch AGX_HOME.
	process.env.AGX_TAILSCALE_AUTH_KEY = TS_AUTH_KEY;
}
if (ATTEST_OWNER && !process.env.DEMO_BUZZ_URL) {
	die(
		"DEMO_ATTEST_OWNER needs a pinned relay: DEMO_BUZZ_URL=wss://<relay>.",
		"Autodetection only probes localhost, and a write-gated relay must be named anyway.",
	);
}
// A typo seen in the wild: DEMO_BUSS_URL (double S) instead of DEMO_BUZZ_URL.
if (!process.env.DEMO_BUZZ_URL && process.env.DEMO_BUSS_URL) {
	die(
		"DEMO_BUSS_URL is not a known variable — did you mean DEMO_BUZZ_URL (double Z)?",
		`Re-run with DEMO_BUZZ_URL=${process.env.DEMO_BUSS_URL}`,
	);
}

export interface DemoSetup {
	/** Tailscale (bundled tsnet) mode is on. */
	tailscale: boolean;
	/** The 1:1 payload relay for this run: DEMO_RELAY_URL or the local one. */
	payloadRelayUrl: string;
	/** Whether the demo must start (and owns) the local AGX relay. */
	localRelayNeeded: boolean;
	/** The port this run's own local relay must listen on — the default 7447
	 * when free, else the next free port (a relay some other process owns is
	 * never killed). Set by {@link DemoSetup.ownLocalRelay}. */
	localRelayPort: number;
	/** The attesting relay member, or null in non-attested mode. */
	attestOwner: string;
	/** Seconds of validity for every attestation this run mints. */
	attestTtl: number;
	/** Copy the attesting member's profile into the demo's scratch home
	 * (identity included — minting needs it); the demo never writes to the
	 * original home. */
	ensureOwnerProfile(home: string): void;
	/** The conditions for one attestation: `any` covers several kinds (a room
	 * owner: create/staff/settle/post); `kind=9` posts only. Both are
	 * time-bounded. */
	attestConditions(kinds: "any" | "kind=9"): string;
	/** The minted attestation stored in a demo profile's config, or null. */
	attestationFor(home: string, profile: string): unknown | undefined;
	/** Start the script's OWN tsnet node and a proxied WebSocket on it
	 * (tailscale mode only; a no-op otherwise). The demo owns `stop()`. */
	startScriptNode(hostname: string): Promise<{
		wsImpl: unknown;
		url: string;
		stop(): Promise<void>;
	}>;
	/** Round-trip the payload relay: a kind-1059 REQ must be answered (AGX
	 * traffic is gift-wrapped only; other kinds are irrelevant). Loud on
	 * failure, with the relay's refusal verbatim. */
	probePayloadRelay(wsImpl: unknown | undefined, deadlineMs: number): Promise<void>;
	/** Pick the port this run's own relay listens on: the default 7447 when
	 * free, else the next free port (which the payload-relay URL then aims
	 * at). Nothing that belongs to another process is ever killed — a relay
	 * some earlier run left behind keeps running, and the demo moves over. */
	ownLocalRelay(): Promise<void>;
}

/** The owner-profile copies this demo made (each holds a private key). */
const ownerCopies: string[] = [];
let exitHookInstalled = false;

/** Whether `port` is free to listen on right now. */
function portFree(port: number): Promise<boolean> {
	return new Promise((resolve) => {
		const server = createServer();
		server.once("error", () => resolve(false));
		server.listen(port, "127.0.0.1", () => {
			server.close(() => resolve(true));
		});
	});
}

export function demoSetup(): DemoSetup {
	/** The explicit `ws` implementation the SOCKS wrapper needs as its base. */
	const Ws = require2(require2.resolve("ws", { paths: [join(REPO, "packages/nostr")] }));
	const { createProxyWebSocket } = require2(join(REPO, "packages/nostr/dist/index.js"));
	const { startTailscaleRelayProxy } = require2(join(REPO, "integrations/tailscale/dist/index.js"));

	let scriptNode: { url: string; stop(): Promise<void> } | null = null;

	const setup: DemoSetup = {
		tailscale: TAILSCALE,
		payloadRelayUrl: PAYLOAD_RELAY_URL,
		localRelayNeeded: !TAILSCALE,
		localRelayPort: AGX_RELAY_PORT_DEFAULT,
		attestOwner: ATTEST_OWNER,
		attestTtl: ATTEST_TTL,

		ensureOwnerProfile(home: string): void {
			const source = join(ATTEST_HOME, "profiles", ATTEST_OWNER);
			if (!existsSync(join(source, "identity.json"))) {
				die(
					`DEMO_ATTEST_OWNER: no profile "${ATTEST_OWNER}" with an identity under ${ATTEST_HOME}`,
					"(pass DEMO_ATTEST_HOME=<dir> if it lives in another AGX_HOME)",
				);
			}
			const dest = join(home, "profiles", ATTEST_OWNER);
			cpSync(source, dest, { recursive: true });
			// The copy carries the OWNER's identity.json (a private key): it is
			// deleted when this process exits, so the key does not linger in
			// $TMPDIR after the demo.
			ownerCopies.push(dest);
			if (!exitHookInstalled) {
				exitHookInstalled = true;
				process.once("exit", () => {
					for (const dir of ownerCopies) {
						rmSync(dir, { recursive: true, force: true });
					}
				});
			}
		},

		attestConditions(kinds: "any" | "kind=9"): string {
			const bound = `created_at<${Math.floor(Date.now() / 1000) + ATTEST_TTL}`;
			return kinds === "any" ? bound : `kind=9&${bound}`;
		},

		attestationFor(home: string, profile: string): unknown | undefined {
			if (!ATTEST_OWNER) return undefined;
			const configPath = join(home, "config.json");
			if (!existsSync(configPath)) return undefined;
			const config = JSON.parse(readFileSync(configPath, "utf8")) as {
				profiles: Record<string, { roomAttestation?: unknown }>;
			};
			return config.profiles[profile]?.roomAttestation;
		},

		async startScriptNode(hostname: string) {
			if (!TAILSCALE) {
				return { wsImpl: undefined, url: "", stop: async () => {} };
			}
			console.log(`> Starting the script's own tsnet node (${hostname}${TS_STATE_DIR ? `, state dir ${TS_STATE_DIR}` : ", ephemeral state"})…`);
			scriptNode = await startTailscaleRelayProxy({
				authKey: TS_AUTH_KEY,
				hostname,
				stateDir: TS_STATE_DIR,
				ephemeral: !TS_STATE_DIR,
			});
			const wsImpl = await createProxyWebSocket(scriptNode.url, Ws);
			console.log(
				`> tsnet node ready — relay proxy at ${scriptNode.url.replace(/\/\/[^@]*@/, "//redacted@")}.`,
			);
			return { wsImpl, url: scriptNode.url, stop: () => scriptNode!.stop() };
		},

		/** Round-trip the payload relay: a kind-1059 REQ must be answered (AGX
		 * traffic is gift-wrapped only; other kinds are irrelevant). Loud on
		 * failure, with the relay's refusal verbatim — a raw socket round-trip,
		 * NOT fetchByFilterWithStatus, whose failures summary would swallow the
		 * CLOSED reason the diagnosis needs. */
		probePayloadRelay(wsImpl: unknown | undefined, deadlineMs: number) {
			if (PAYLOAD_RELAY_URL === AGX_RELAY_URL) {
				return Promise.resolve(); // the demo starts the local relay itself and probes by port
			}
			const roundTrip = (timeoutMs = 10_000): Promise<string> => {
				const Base = (wsImpl ?? Ws) as unknown as
					| (new (url: string) => {
							on(event: string, handler: (arg: never) => void): void;
							send(data: string): void;
							close(): void;
					  })
					| undefined;
				if (!Base) {
					return Promise.resolve("no WebSocket implementation available");
				}
				return new Promise((resolveRound) => {
					let settled = false;
					let notice = "";
					const finish = (reason: string) => {
						if (settled) return;
						settled = true;
						clearTimeout(timer);
						try { socket.close(); } catch { /* already gone */ }
						resolveRound(reason);
					};
					const timer = setTimeout(
						() => finish(notice ? `no answer; last NOTICE: ${notice}` : "no EOSE/EVENT/CLOSED within the timeout"),
						timeoutMs,
					);
					const socket = new Base(PAYLOAD_RELAY_URL);
					// Mirror the transport's real inbox poll (relay-pool.ts): the
					// payload relay may be scoped to inbox-shaped subscriptions —
					// "filter must have exactly one author, p tag, or e tag" — so
					// the probe carries a single throwaway `#p` (an unknown key:
					// the relay only validates the shape, then answers EOSE).
					const { generateKeypair, publicKeyFromSecret } = require2(join(REPO, "packages/nostr/dist/index.js"));
					const probePubkey = publicKeyFromSecret(generateKeypair().secretKey);
					socket.on("open", () => socket.send(JSON.stringify(["REQ", "agx-payload-probe", { kinds: [1059], "#p": [probePubkey], limit: 1 }])));
					socket.on("message", (data: unknown) => {
						try {
							const frame = JSON.parse(String(data)) as [string, unknown, unknown?];
							if (frame[0] === "EOSE" || frame[0] === "EVENT") finish("");
							else if (frame[0] === "CLOSED") finish(typeof frame[2] === "string" ? frame[2] : "closed without a reason");
							else if (frame[0] === "NOTICE") notice = typeof frame[1] === "string" ? frame[1] : notice;
						} catch {
							// non-JSON frame — let the timeout report it
						}
					});
					socket.on("error", (error: unknown) => finish(`socket error: ${error instanceof Error ? error.message : String(error)}`));
					socket.on("close", () => finish(notice ? `closed before answering; last NOTICE: ${notice}` : "closed before answering"));
				});
			};
			const run = async () => {
				const deadline = Date.now() + deadlineMs;
				let lastError = "";
				let attempt = 0;
				while (Date.now() < deadline) {
					attempt += 1;
					const reason = await roundTrip();
					if (reason === "") {
						return;
					}
					lastError = reason;
					if (attempt === 1 || attempt % 5 === 0) {
						console.error(
							`[payload-relay] ${PAYLOAD_RELAY_URL} → ${lastError} (still trying, ${Math.max(0, Math.round((deadline - Date.now()) / 1000))}s left)`,
						);
					}
					await new Promise((r) => setTimeout(r, 500));
				}
				throw new Error(
					`the payload relay at ${PAYLOAD_RELAY_URL} refused the transport-shaped inbox probe: ${lastError}.` +
						"\nAGX 1:1 traffic travels ONLY as NIP-59 gift wraps (kind 1059), polled with a single `#p` tag" +
						" (the transport's inbox shape, relay-pool.ts). If this relay's filter policy rejects even that shape" +
						" (verbatim reason above), it cannot carry AGX payloads — point DEMO_RELAY_URL at one that can" +
						" (strfry, or `agx relay` behind `tailscale serve` on the tailnet).",
				);
			};
			return run();
		},

		ownLocalRelay(): Promise<void> {
			if (TAILSCALE) return Promise.resolve();
			const find = async (): Promise<void> => {
				for (let port = 7447; port < 7447 + 50; port++) {
					if (await portFree(port)) {
						if (port !== AGX_RELAY_PORT_DEFAULT) {
							// The default port is taken by something we do not own —
							// aim this run's relay (and every payload dial) at the
							// free one instead of killing the occupier.
							setup.payloadRelayUrl = `ws://127.0.0.1:${port}`;
						}
						setup.localRelayPort = port;
						return;
					}
				}
				die(
					"No free port found in 7447..7496 for the local AGX relay.",
					"(stop the stale relay yourself, or free a port in that range)",
				);
			};
			return find();
		},
	};
	return setup;
}

/** Where the demos' own BuzzClients get the proxied WebSocket (tailscale) —
 * `undefined` dials directly. */
export function wsImplFor(setup: DemoSetup, scriptWs: unknown): unknown | undefined {
	return setup.tailscale ? scriptWs : undefined;
}
