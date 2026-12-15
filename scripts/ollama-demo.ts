/**
 * Automated AGX × Buzz × Ollama flow — the local-LLM example, end to end.
 *
 * Brings up (or reuses) the stack, mints throwaway profiles, creates and staffs
 * a room, starts the LLM agents from examples/ollama/runner.mjs, requests
 * `workflow.lead`, and verifies the room's coordination and payload isolation.
 * A human viewer staffed into the room watches passively in Buzz (ciphertext
 * when DEMO_ROOM_KEY arms the seal). The room is archived only with
 * DEMO_ARCHIVE=1.
 *
 * Prerequisites:
 *   1. Built CLI:             pnpm install && pnpm build
 *   2. A running Buzz relay   (detected at preflight: wss://localhost:3443 —
 *      the terminator this script starts when :3443 is free — then plain
 *      ws://localhost:3000; pin with DEMO_BUZZ_URL / DEMO_TLS_CERT)
 *   3. Ollama running with a tool-capable model pulled (default qwen3:8b)
 *   4. Node 22.6+ (runs .ts directly)
 *
 * The TLS terminator (scripts/buzz-tls-proxy.mjs) is started here if :3443 is
 * free, using DEMO_TLS_CERT / DEMO_TLS_KEY (default the mkcert scratch paths
 * under $TMPDIR/buzz-tls/). An already-running proxy is reused.
 *
 * Modes (DEMO_MODE):
 *   ondemand  (default) — only the lead serves; its peerless ctx.spawn calls
 *             find no advertised capability, so the lead CREATES its sub-agents
 *             on demand (--spawn-new). The purest showcase of spawning.
 *   existing  — auditor + summarizer run as ordinary advertised agents; the
 *             lead's dispatch finds them over Agent Cards.
 *
 *   node scripts/ollama-demo.ts
 *   DEMO_MODE=existing DEMO_HUMAN_NPUB=npub1… node scripts/ollama-demo.ts
 *   DEMO_ROOM_KEY=1 node scripts/ollama-demo.ts    # seal the room (BYO AES-256 key)
 *
 * The full stack (shared across all demos — see scripts/lib/demo-setup.ts):
 * DEMO_ATTEST_OWNER=<relay-member profile> (NIP-OA, bounded grants),
 * DEMO_BUZZ_URL / DEMO_RELAY_URL / DEMO_TAILSCALE=1 + DEMO_TS_AUTHKEY (both
 * transports through the bundled tsnet proxy; spawned on-demand sub-agents
 * inherit the opt-in). Each flag is independent; combinations fine.
 *
 * One limitation on write-gated relays: the lead's ON-DEMAND sub-agents
 * cannot inherit its owner attestation (NIP-OA binds it to the lead's key),
 * so their room mirroring is refused and they run unattached — the task
 * itself is unaffected (statuses come from the lead). Use DEMO_MODE=existing
 * with pre-attested workers, or have the operator admit spawned keys.
 *
 * Everything prints live to stdout. The scratch AGX_HOME is deleted at the end
 * unless DEMO_KEEP=1.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { connect as tcpConnect } from "node:net";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { demoSetup, wsImplFor } from "./lib/demo-setup.ts";

const REPO = resolve(fileURLToPath(new URL("..", import.meta.url)));
const AGX = join(REPO, "packages/cli/dist/agx.js");
const RUNNER = join(REPO, "examples/ollama/runner.mjs");
const PROXY = join(REPO, "scripts/buzz-tls-proxy.mjs");

let BUZZ_URL = process.env.DEMO_BUZZ_URL ?? "";
const DEFAULT_CERT = join(tmpdir(), "buzz-tls/server.pem");
const DEFAULT_KEY = join(tmpdir(), "buzz-tls/server-key.pem");
let TLS_CERT = process.env.DEMO_TLS_CERT ?? (existsSync(DEFAULT_CERT) ? DEFAULT_CERT : undefined);
const TLS_KEY = process.env.DEMO_TLS_KEY ?? (existsSync(DEFAULT_KEY) ? DEFAULT_KEY : undefined);
const OLLAMA_HOST = process.env.OLLAMA_HOST ?? "http://127.0.0.1:11434";
const OLLAMA_MODEL = process.env.OLLAMA_MODEL ?? "qwen3:8b";
const OLLAMA_THINK = process.env.OLLAMA_THINK;
const MODE = process.env.DEMO_MODE ?? "ondemand"; // ondemand | existing
/** The Buzz dev viewer (the app's `BUZZ_DEV_VIEWER`) — staffed into the room
 * so a human watching in Buzz sees the flow live. Override the key with
 * DEMO_HUMAN_NPUB; skip staffing entirely with DEMO_STAFF_HUMAN=0. */
const DEFAULT_HUMAN_NPUB = "npub1ptjwdff9l9d96fh94r8dgk5kh8hnyemdww7krxuk4a0v9j79yqdqeam3hw";
const HUMAN_NPUB = process.env.DEMO_HUMAN_NPUB ?? DEFAULT_HUMAN_NPUB;
const APP_URL = process.env.DEMO_APP_URL ?? "http://localhost:1431";
const AGX_RELAY_URL = "ws://127.0.0.1:7447";

const require = createRequire(import.meta.url);
const {
	BuzzClient,
	aesRoomCipher,
	createRoom,
	decodeRoomKey,
	encodeRoomKey,
	generateRoomKey,
	postStatus,
	readRoomHistory,
} = require(join(REPO, "integrations/buzz/dist/index.js"));
const { localSigner, generateKeypair } = require(join(REPO, "packages/nostr/dist/index.js"));

if (!existsSync(AGX)) {
	console.error(`agx is not built (${AGX}). Run: pnpm install && pnpm build`);
	process.exit(1);
}
if (!existsSync(RUNNER)) {
	console.error(`runner missing (${RUNNER})`);
	process.exit(1);
}
if (MODE !== "ondemand" && MODE !== "existing") {
	console.error(`DEMO_MODE must be "ondemand" or "existing" (got "${MODE}")`);
	process.exit(1);
}

/**
 * Client-side room encryption (BYO key), via DEMO_ROOM_KEY — or a shell
 * AGX_ROOM_KEY, so the script always reads with the SAME key its agents seal
 * with (a stale shell key with a keyless script was a "sealed — no room key"
 * mystery):
 *
 *   DEMO_ROOM_KEY=1 | auto   generate a fresh AES-256 key (printed once)
 *   DEMO_ROOM_KEY=<hex/b64>  use that key
 *   DEMO_ROOM_KEY=0          force plaintext even if AGX_ROOM_KEY is set
 *   (neither set)            AGX_ROOM_KEY if exported, else plaintext
 *
 * When armed, this script's own relay clients seal and open kind-9 bodies and
 * every spawned `agx` command (and the sub-agents it mints) inherits the key,
 * so every serve seals. The key never reaches the relay: the human viewer in
 * Buzz — the operator's view — sees ciphertext.
 */
const DEMO_ROOM_KEY = process.env.DEMO_ROOM_KEY;
let ROOM_CIPHER: ReturnType<typeof aesRoomCipher> | undefined;
{
	const wanted =
		DEMO_ROOM_KEY !== undefined && DEMO_ROOM_KEY !== ""
			? DEMO_ROOM_KEY === "0" || DEMO_ROOM_KEY === "false"
				? undefined
				: DEMO_ROOM_KEY
			: process.env.AGX_ROOM_KEY;
	if (wanted) {
		const keyText =
			wanted === "1" || wanted === "auto" || wanted === "generate"
				? encodeRoomKey(generateRoomKey())
				: wanted;
		try {
			ROOM_CIPHER = aesRoomCipher(decodeRoomKey(keyText));
		} catch {
			console.error(
				`The room key (DEMO_ROOM_KEY${DEMO_ROOM_KEY ? "" : "/AGX_ROOM_KEY"}) is not valid: 64 hex characters, or 32 bytes of base64. Generate one with: agx room keygen`,
			);
			process.exit(1);
		}
		process.env.AGX_ROOM_KEY = keyText;
	}
}

const SEALED = ROOM_CIPHER !== undefined;

// ------------------------------------------------------------------ demo log

let section = 0;
function say(line = ""): void {
	console.log(line);
}
function heading(title: string): void {
	section += 1;
	say("");
	say(`== ${section}. ${title}`);
}
function note(text: string): void {
	say(`   ${text}`);
}

// ------------------------------------------------------------------ plumbing

const home = mkdtempSync(join(tmpdir(), "agx-ollama-flow-"));
const children: ChildProcess[] = [];
/** Cross-cutting setup (Tailscale / payload relay / NIP-OA attestation):
 * shared with the other demos via scripts/lib/demo-setup.ts. */
const setup = demoSetup();
/** The preflight probe runs as its own (attested) profile on write-gated
 * relays: its round-trip creates a room (kind 9007) and posts (kind 9). */
const PROBE_PROFILE = "ollama-demo-probe";
let scriptWs: unknown;
let scriptNodeStop: () => Promise<void> = async () => {};
/** The serve children, by name — their logs are the ONLY place a handler's
 * real error appears (the peer sees a generic "handler failed" by design). */
const serveLogs: { name: string; output: () => string }[] = [];
/** The live room subscription (ground truth of what the room contains). */
let roomStreamClient: { close(): void } | null = null;

interface RoomStreamMessage {
	content: string;
	status: string | null;
	/** Set when the body was sealed and this stream has no matching key. */
	undecryptable?: boolean;
}

interface Run {
	code: number | null;
	stdout: string;
	stderr: string;
}

function envFor(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
	return {
		...process.env,
		AGX_HOME: home,
		NO_COLOR: "1",
		OLLAMA_HOST,
		OLLAMA_MODEL,
		...(OLLAMA_THINK ? { OLLAMA_THINK } : {}),
		...extra,
	};
}

function agxSync(profile: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}): Run {
	const result = spawnSync(process.execPath, [AGX, "--profile", profile, ...args], {
		env: envFor(extraEnv),
		encoding: "utf8",
		timeout: 120_000,
	});
	return { code: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

async function agxAsync(profile: string, args: string[]): Promise<Run> {
	return new Promise((resolveRun, reject) => {
		const child = spawn(process.execPath, [AGX, "--profile", profile, ...args], {
			env: envFor(),
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout?.on("data", (d: Buffer) => (stdout += d.toString()));
		child.stderr?.on("data", (d: Buffer) => (stderr += d.toString()));
		child.on("error", reject);
		child.on("close", (code) => resolveRun({ code, stdout, stderr }));
	});
}

/** Stream a child's output LIVE (prefixed), while keeping the buffer the flow
 * waits on ("watching for messages") and the failure dump uses. Nothing is
 * held back to the end: the operator watches the agents work as it happens. */
function collect(name: string, child: ChildProcess): { child: ChildProcess; output: () => string } {
	let out = "";
	let rest = "";
	const onChunk = (d: Buffer): void => {
		out += d.toString();
		rest += d.toString();
		const lines = rest.split("\n");
		rest = lines.pop() ?? "";
		for (const line of lines) {
			if (line.trim()) {
				console.log(`[${name}] ${line}`);
			}
		}
	};
	child.stdout?.on("data", onChunk);
	child.stderr?.on("data", onChunk);
	child.on("close", (code) => {
		if (rest.trim()) {
			console.log(`[${name}] ${rest}`);
		}
		if (code !== null && code !== 0) {
			console.error(`[${name}] exited with ${code}:\n${out.slice(-2000)}`);
		}
	});
	return { child, output: () => out };
}

function startBackground(name: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}): {
	child: ChildProcess;
	output: () => string;
} {
	const child = spawn(process.execPath, [AGX, ...args], {
		env: envFor(extraEnv),
		stdio: ["ignore", "pipe", "pipe"],
	});
	children.push(child);
	return collect(name, child);
}

/** A bare node script (not an agx command): the TLS terminator. */
function startNode(name: string, args: string[]): { child: ChildProcess; output: () => string } {
	const child = spawn(process.execPath, args, {
		env: envFor(),
		stdio: ["ignore", "pipe", "pipe"],
	});
	children.push(child);
	return collect(name, child);
}

async function until(condition: () => boolean | Promise<boolean>, timeoutMs: number, what: string): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!(await condition())) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await sleep(200);
	}
}

function portOpen(port: number): Promise<boolean> {
	return new Promise((resolveOpen) => {
		const socket = tcpConnect(port, "127.0.0.1");
		socket.once("connect", () => {
			socket.destroy();
			resolveOpen(true);
		});
		socket.once("error", () => resolveOpen(false));
	});
}

/** SIGTERM every child, wait (bounded) for them to actually exit, SIGKILL
 * stragglers — the scratch home can only be removed once nothing writes to it. */
async function cleanup(): Promise<void> {
	try {
		roomStreamClient?.close();
	} catch {
		// already gone
	}
	await scriptNodeStop();
	for (const child of children) {
		if (child.exitCode === null) {
			child.kill("SIGTERM");
		}
	}
	await Promise.race([
		Promise.all(children.map((child) => new Promise<void>((res) => child.once("close", () => res())))),
		sleep(5_000),
	]);
	for (const child of children) {
		if (child.exitCode === null) {
			child.kill("SIGKILL");
		}
	}
	await Promise.race([
		Promise.all(children.map((child) => new Promise<void>((res) => child.once("close", () => res())))),
		sleep(2_000),
	]);
}

function dumpServeLogs(): void {
	for (const { name, output } of serveLogs) {
		const lines = output().split("\n");
		say("");
		say(`--- ${name} (last ${Math.min(40, lines.length)} lines) ---`);
		say(lines.slice(-40).join("\n") || "(no output)");
	}
}

async function removeHome(): Promise<void> {
	if (process.env.DEMO_KEEP) {
		return;
	}
	for (let attempt = 0; attempt < 3; attempt++) {
		try {
			rmSync(home, { recursive: true, force: true });
			return;
		} catch {
			await sleep(1_000); // a late child write; retry after it settles
		}
	}
	console.error(`note: could not remove the scratch home ${home} — remove it by hand (or rerun with DEMO_KEEP=1)`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function roomCa(): import("@nostr-agx/buzz").TlsCa | undefined {
	return TLS_CERT ? readFileSync(TLS_CERT) : undefined;
}

/** Where a TLS trust anchor might live, best first. The mkcert root is
 * resolved through `mkcert -CAROOT` when mkcert is installed. */
function certCandidates(): string[] {
	const candidates = [TLS_CERT, DEFAULT_CERT];
	try {
		const caroot = require("node:child_process").execSync("mkcert -CAROOT", { encoding: "utf8" }).trim();
		if (caroot) candidates.push(join(caroot, "rootCA.pem"));
	} catch {
		// mkcert not installed — the file candidates still apply
	}
	return [...new Set(candidates.filter((candidate) => candidate && existsSync(candidate)))];
}

function signerFor(profile: string): unknown {
	const identity = JSON.parse(readFileSync(join(home, "profiles", profile, "identity.json"), "utf8")) as {
		secretKeyHex: string;
	};
	return localSigner(new Uint8Array(identity.secretKeyHex.match(/.{2}/g)!.map((h) => parseInt(h, 16))));
}

/** One NIP-42 write/read round-trip against an explicit URL + anchor. A write
 * round-trip, not just an open port: the relay binds before its startup
 * probes finish, and events accepted in that window do not survive. */
async function probeRelay(url: string, cert: string | undefined, deadlineMs: number): Promise<void> {
	const deadline = Date.now() + deadlineMs;
	let lastError = "";
	while (Date.now() < deadline) {
		const client = new BuzzClient({
			url,
			signer: setup.attestOwner ? signerFor(PROBE_PROFILE) : demoSigner(),
			reconnect: false,
			ca: cert ? readFileSync(cert) : undefined,
			wsImpl: wsImplFor(setup, scriptWs),
			...(setup.attestOwner ? { ownerAttestation: attestationFor(PROBE_PROFILE) } : {}),
		});
		try {
			await client.connect();
			const probe = await createRoom(client, { name: `task:ollama-demo-probe:${Date.now().toString(36)}` });
			if (!probe.ok) throw new Error(`create refused: ${probe.message}`);
			await postStatus(client, { h: probe.h, text: "readiness probe" });
			const history = await readRoomHistory(client, probe.h);
			if (history.length === 0) throw new Error("write round-trip not served yet");
			client.close();
			return;
		} catch (error) {
			lastError = error instanceof Error ? error.message : String(error);
			client.close();
			await sleep(1_500);
		}
	}
	throw new Error(lastError || "no answer");
}

/** Pick the URL + trust anchor that actually answers: the pinned URL first,
 * then the TLS-fronted relay (the default this script may have just started),
 * then plain. Every attempt is printed — a downed relay is loud, never a
 * silent loop. */
async function detectRelay(): Promise<void> {
	if (BUZZ_URL) {
		await probeRelay(BUZZ_URL, TLS_CERT, 15_000);
		return;
	}
	const combos: { url: string; cert?: string }[] = [];
	for (const cert of certCandidates()) {
		combos.push({ url: "wss://localhost:3443", cert });
	}
	combos.push({ url: "ws://localhost:3000" });
	for (const combo of combos) {
		try {
			await probeRelay(combo.url, combo.cert, 8_000);
			BUZZ_URL = combo.url;
			TLS_CERT = combo.cert;
			console.log(
				`> Relay detected: ${BUZZ_URL}${TLS_CERT ? ` (trusting ${TLS_CERT})` : " (plain)"}`,
			);
			if (combo.url.startsWith("ws:")) {
				note("Fell back to PLAIN ws:// — fine for the agents, but the Buzz Desktop deep link needs wss:// (run scripts/buzz-tls-proxy.mjs).");
			}
			return;
		} catch (error) {
			console.error(
				`[detect] ${combo.url} ${combo.cert ?? "(plain)"} → ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	throw new Error(
		"Preflight requirement not met: no Buzz relay answered a NIP-42 round-trip on any known transport." +
			"\nBring your relay up first (buzz checkout: `just relay`), keep the TLS terminator on :3443" +
			" (this script starts scripts/buzz-tls-proxy.mjs when the port is free — its upstream must be a running relay on :3000)," +
			" or pin it with DEMO_BUZZ_URL/DEMO_TLS_CERT.",
	);
}

function demoSigner(): unknown {
	const { secretKey } = generateKeypair() as { secretKey: Uint8Array };
	return localSigner(secretKey);
}

/** The minted NIP-OA attestation stored in a demo profile's config. */
function attestationFor(profile: string): unknown {
	const att = setup.attestationFor(home, profile);
	if (!att) {
		throw new Error(`no owner attestation stored for ${profile} — did "room attest" run?`);
	}
	return att;
}

async function readRoom(profile: string, roomId: string): Promise<
	{ content: string; status: string | null }[]
> {
	const deadline = Date.now() + 120_000;
	let lastError = "";
	while (Date.now() < deadline) {
		const client = new BuzzClient({ url: BUZZ_URL, signer: signerFor(profile), reconnect: false, ca: roomCa(), roomCipher: ROOM_CIPHER, wsImpl: wsImplFor(setup, scriptWs), ...(setup.attestOwner ? { ownerAttestation: attestationFor(profile) } : {}) });
		try {
			await client.connect();
			const history = await readRoomHistory(client, roomId);
			client.close();
			return history as { content: string; status: string | null }[];
		} catch (error) {
			lastError = error instanceof Error ? error.message : String(error);
			client.close();
			await sleep(1_500);
		}
	}
	throw new Error(`${profile} could not read the room: ${lastError}`);
}

async function waitForOllama(): Promise<void> {
	let lastError = "";
	const deadline = Date.now() + 30_000;
	while (Date.now() < deadline) {
		try {
			const res = await fetch(`${OLLAMA_HOST}/api/tags`);
			if (res.ok) {
				const tags = (await res.json()) as { models?: { name: string }[] };
				const names = (tags.models ?? []).map((m) => m.name);
				if (names.some((n) => n === OLLAMA_MODEL || n.split(":")[0] === OLLAMA_MODEL.split(":")[0])) {
					return;
				}
				lastError = `model "${OLLAMA_MODEL}" is not pulled — run: ollama pull ${OLLAMA_MODEL} (have: ${names.slice(0, 5).join(", ")})`;
			}
		} catch (error) {
			lastError = error instanceof Error ? error.message : String(error);
		}
		await sleep(1_000);
	}
	throw new Error(`Ollama is not usable at ${OLLAMA_HOST}: ${lastError || "no answer"}`);
}

// ------------------------------------------------------------------ the flow

async function main(): Promise<void> {
	say("# AGX × Buzz × Ollama flow");
	say("");
	say(`Mode: ${MODE} · room relay: ${BUZZ_URL || "detected at preflight"} · model: ${OLLAMA_MODEL}@${OLLAMA_HOST}`);
	say(`Scratch AGX_HOME: ${home}${process.env.DEMO_KEEP ? " (kept)" : ""}`);
	if (!SEALED) {
		note("Rooms are plaintext on the wire here. Run with DEMO_ROOM_KEY=1 to seal every room body client-side (AES-256-GCM): the relay operator and the human viewer in Buzz then see ciphertext — the agents still converse as usual, because they hold the key.");
	}

	if (setup.attestOwner) {
		setup.ensureOwnerProfile(home);
	}
	if (setup.tailscale) {
		const node = await setup.startScriptNode("agx-ollama");
		scriptWs = node.wsImpl;
		scriptNodeStop = node.stop;
	}
	if (setup.attestOwner) {
		// The probe identity must exist and be attested BEFORE the probe: on a
		// write-gated relay a fresh throwaway key cannot even answer the probe.
		agxSync(PROBE_PROFILE, ["identity", "new"]);
		if (setup.tailscale) {
			agxSync(PROBE_PROFILE, ["tailscale", "enable", "--no-up", "--hostname", `agx-${PROBE_PROFILE}`]);
		}
		agxSync(PROBE_PROFILE, ["room", "attest", "--owner", setup.attestOwner, "--conditions", setup.attestConditions("any")]);
	}
	heading("Preflight — relay, TLS, payload transport, Ollama");
	if (!(await portOpen(3443))) {
		if (!TLS_CERT || !TLS_KEY) {
			throw new Error(
				`:3443 is not listening and no TLS cert found (looked for ${DEFAULT_CERT}).\n` +
					"Create one with:\n  mkdir -p $TMPDIR/buzz-tls && cd $TMPDIR/buzz-tls\n  mkcert -cert-file server.pem -key-file server-key.pem localhost 127.0.0.1\n" +
					"…or start scripts/buzz-tls-proxy.mjs yourself, or pass DEMO_TLS_CERT/DEMO_TLS_KEY.",
			);
		}
		startNode("buzz-tls-proxy", [PROXY, "--cert", TLS_CERT, "--key", TLS_KEY]);
		await until(() => portOpen(3443), 15_000, "the TLS proxy");
		note("Started the TLS terminator on :3443.");
	} else {
		note("Reusing the already-running TLS terminator on :3443.");
	}
	await detectRelay();
	note(`Buzz relay answered a NIP-42 write round-trip at ${BUZZ_URL}${TLS_CERT ? ` (trusting ${TLS_CERT})` : ""}.`);
	if (setup.tailscale) {
		await setup.probePayloadRelay(scriptWs, 120_000);
		note(`Payload relay reachable at ${setup.payloadRelayUrl} (a kind-1059 REQ round-trip succeeded, through the same proxy).`);
	} else {
		// The payload relay must be OURS, and stay ours: the demos used to REUSE a
		// relay already listening on 7447, but that relay is a child of whichever
		// earlier run started it — when that run exits it takes the relay down, and
		// this run's every later publish fails mid-flight (subtask publishes, the
		// failure reply — a runaway of "publish failed" and a 300 s timeout).
		// Aim this run's relay at a port WE own — the default 7447 when free, the
		// next free port otherwise. A relay some other process left listening is
		// never killed: it is not ours to kill.
		await setup.ownLocalRelay();
		startBackground("agx-relay", ["relay", "--port", String(setup.localRelayPort)]);
		await until(() => portOpen(setup.localRelayPort), 15_000, "the AGX payload relay");
		note(`Started the AGX payload relay on ${setup.payloadRelayUrl} (a port this run owns; nothing of anyone else's was killed).`);
	}
	await waitForOllama();
	note(`Ollama answered at ${OLLAMA_HOST} with model ${OLLAMA_MODEL}.`);

	heading("Identities and trust edges");
	const displayNames: Record<string, string> = {
		"ollama-requester": "Requester",
		"ollama-lead": "Ollama Lead",
		"ollama-auditor": "Ollama Auditor",
		"ollama-summarizer": "Ollama Summarizer",
	};
	const profiles = MODE === "existing"
		? ["ollama-requester", "ollama-lead", "ollama-auditor", "ollama-summarizer"]
		: ["ollama-requester", "ollama-lead"];
	for (const profile of profiles) {
		agxSync(profile, ["identity", "new"]);
		agxSync(profile, ["config", "set", "relays", setup.payloadRelayUrl]);
		agxSync(profile, ["config", "set", "roomRelay", BUZZ_URL]);
		agxSync(profile, ["config", "set", "org", displayNames[profile] ?? profile]);
		if (TLS_CERT) agxSync(profile, ["config", "set", "roomRelayCa", TLS_CERT]);
		if (setup.tailscale) {
			// Opt in per profile; each agx child starts its own tsnet node
			// lazily. Spawned on-demand sub-agents inherit the opt-in.
			agxSync(profile, ["tailscale", "enable", "--no-up", "--hostname", `agx-${profile}`]);
		}
		if (setup.attestOwner) {
			// The requester creates/staffs/posts — a time-bounded any-kind
			// grant; the workers post kind 9 only.
			const kinds = profile === "ollama-requester" ? "any" : "kind=9";
			agxSync(profile, ["room", "attest", "--owner", setup.attestOwner, "--conditions", setup.attestConditions(kinds)]);
		}
	}
	if (setup.tailscale) {
		heading("The tailnet is verified");
		// One enrollment check — the other profiles use the identical path.
		agxSync("ollama-lead", ["tailscale", "up"]);
	}
	const npubOf = (profile: string): string => {
		const run = agxSync(profile, ["identity", "show"]);
		const npub = /npub1[0-9a-z]+/.exec(run.stdout)?.[0];
		if (!npub) throw new Error(`no npub in identity show output for ${profile}`);
		return npub;
	};
	const npubs = Object.fromEntries(profiles.map((p) => [p, npubOf(p)]));
	agxSync("ollama-lead", ["identity", "allow", npubs["ollama-requester"]]);
	note(
		MODE === "existing"
			? "lead allows the requester; auditor + summarizer allow the lead (start them next)."
			: "lead allows the requester. Sub-agents will be created on demand and allow only the lead.",
	);

	heading("Create the room and staff it");
	const created = agxSync("ollama-requester", [
		"--json", "room", "create", `ollama-${Date.now().toString(36)}`,
		"--topic", "invoice-review",
		"--participant", npubs["ollama-lead"],
		...(MODE === "existing" ? ["--participant", npubs["ollama-auditor"], "--participant", npubs["ollama-summarizer"]] : []),
		"--channel-type", "stream",
	]);
	const { roomId } = JSON.parse(created.stdout) as { roomId: string };
	if (HUMAN_NPUB) {
		const { participantToHex } = require(join(REPO, "integrations/buzz/dist/index.js")) as {
			participantToHex: (participant: string) => string | null;
		};
		const viewerHex = participantToHex(HUMAN_NPUB);
		if (viewerHex) {
			const webOrigin = BUZZ_URL.replace(/^wss:/, "https:").replace(/^ws:/, "http:");
			const deepLink = `${APP_URL}/#buzz=${JSON.stringify({
				version: 1,
				kind: "conversation",
				scope: { viewer: viewerHex, communityOrigin: webOrigin },
				channelId: roomId,
			})}`;
			note(`Open the room in Buzz (deep link):\n   ${deepLink}`);
			note(
				"The app's Node host must trust the relay's CA:\n" +
					`   NODE_EXTRA_CA_CERTS=${TLS_CERT ?? "<cert.pem>"} just web --port 1431`,
			);
		}
		if (process.env.DEMO_STAFF_HUMAN === "0") {
			// Live-route experiment: the app's live pipeline starts on a LIVE
			// kind-44100 member-added notice; staffing here (before the app is
			// watching) may leave the room history-only. Staff by hand while the
			// app sits open on the room, and watch whether messages start
			// streaming without a refresh.
			note(
				"DEMO_STAFF_HUMAN=0 — the viewer is NOT staffed. While the app is open on the room, run:\n" +
					`   npx agx --profile ollama-requester room staff ${roomId} ${HUMAN_NPUB}\n` +
					"  and watch whether the conversation starts streaming live.",
			);
		} else {
			note(
				`Human viewer: ${HUMAN_NPUB} — staffed right before the traffic starts (late staffing keeps their app's live route in step).` +
					(SEALED ? " Their app renders the room as ciphertext — the operator's view, which is the point: an agent holding the key would report readable status through its own channels." : ""),
			);
		}
	} else {
		note("NO HUMAN STAFFED: rooms are member-only. A Buzz viewer who is not staffed sees the room and its participants but NOT A SINGLE MESSAGE. To watch as a human, rerun with: DEMO_HUMAN_NPUB=<your Buzz viewer npub>");
	}
	note(`Room ${roomId} ready (kind:9007 accepted).`);

	// Live room stream: EVERY message the relay accepts, echoed as it lands.
	// This is the ground truth of what the room contains — if the script shows
	// an [room] line the Buzz app does not, the gap is app-side display.
	const { subscribeRoom } = require(join(REPO, "integrations/buzz/dist/index.js")) as {
		subscribeRoom: (client: unknown, params: { h: string; onMessage: (m: RoomStreamMessage) => void }) => unknown;
	};
	roomStreamClient = new BuzzClient({
		url: BUZZ_URL,
		signer: signerFor("ollama-requester"),
		reconnect: true,
		ca: roomCa(),
		wsImpl: wsImplFor(setup, scriptWs),
		...(setup.attestOwner ? { ownerAttestation: attestationFor("ollama-requester") } : {}),
		// Ground truth for THIS script: the requester holds the room key, so
		// sealed bodies print plain. The relay stored ciphertext.
		roomCipher: ROOM_CIPHER,
	});
	await roomStreamClient.connect();
	subscribeRoom(roomStreamClient, {
		h: roomId,
		onMessage: (message) => {
			const preview = message.undecryptable
				? "[sealed — no room key]"
				: message.content.replace(/\s+/g, " ").slice(0, 140);
			console.log(`[room] ${message.status ?? "chat"}  ${preview}`);
		},
	});
	note("Streaming the room live ([room] lines = ground truth of the room's contents).");
	if (SEALED) {
		note(`The room is SEALED client-side (AES-256-GCM): this stream reads plain because the requester holds the key; the relay stores ciphertext only. Room key (share out-of-band, never with the relay): ${process.env.AGX_ROOM_KEY}`);
	}

	heading(`Start the agents (${MODE})`);
	const serves: { child: ChildProcess; output: () => string }[] = [];
	if (MODE === "existing") {
		for (const profile of ["ollama-auditor", "ollama-summarizer"]) {
			serves.push(
				startBackground(`${profile}-serve`, [
					"--profile", profile,
					"serve", "--advertise",
					// Attached to the room: their statuses and activity stream
					// into the Buzz thread live, next to the lead's.
					"--room", roomId,
					"--handler", RUNNER,
					...(setup.tailscale ? ["--tailscale"] : []),
				]),
			);
		}
		await until(
			() => serves.every((s) => s.output().includes("watching for messages")),
			40_000,
			"the worker serves",
		);
		note("Auditor + summarizer up: advertised (dispatch finds them) and attached to the room (live mirroring).");
		for (const [i, profile] of ["ollama-auditor", "ollama-summarizer"].entries()) {
			serveLogs.push({ name: `${profile}-serve`, output: serves[i]?.output ?? ((): string => "") });
		}
		note("Auditor + summarizer up and advertising — dispatch will find them over Agent Cards.");
	}
	serves.push(
		startBackground("lead-serve", [
			"--profile", "ollama-lead",
			"serve",
			"--room", roomId,
			...(setup.tailscale ? ["--tailscale"] : []),
			...(MODE === "ondemand" ? ["--spawn-new", "--spawn-handler", RUNNER] : []),
			// The spawned sub-agents must be ADMITTED by the room relay too:
			// give each a fresh time-bounded attestation of its own (the
			// parent's is signed for the parent's key and would not verify).
			...(setup.attestOwner ? ["--spawn-owner", setup.attestOwner] : []),
			"--handler", RUNNER,
		]),
	);
	await until(() => serves[serves.length - 1].output().includes("watching for messages"), 40_000, "the lead serve");
	serveLogs.push({ name: "lead-serve", output: serves[serves.length - 1].output });
	note(
		MODE === "ondemand"
			? "Lead up with --spawn-new: peerless ctx.spawn calls will CREATE the sub-agents."
			: "Lead up and attached to the room.",
	);

	heading("Request workflow.lead");
	if (HUMAN_NPUB && process.env.DEMO_STAFF_HUMAN !== "0") {
		// Staffed NOW, seconds before the traffic: the app's live route starts
		// when the member-added notice arrives while the viewer's app is
		// watching, and staffing this close to the traffic means the room's
		// whole conversation streams from the first task onward.
		agxSync("ollama-requester", ["room", "staff", roomId, HUMAN_NPUB]);
		await sleep(2_000); // let the viewer's app take the live route
		note(`Human viewer staffed (${HUMAN_NPUB}) — their app should now be streaming this room live.`);
	}
	const payload = { amount: 4200, vendor: "Pixel Partners" };
	const requestStarted = agxAsync("ollama-requester", [
		"request", npubs["ollama-lead"], "workflow.lead",
		"--payload", JSON.stringify(payload),
		"--timeout", "300000",
	]);
	await sleep(8_000); // the task lands; the model starts planning

	const requestRun = await requestStarted;
	if (requestRun.code !== 0) {
		throw new Error(`the lead request failed:\n${requestRun.stdout}${requestRun.stderr}`);
	}
	say(requestRun.stdout.trimEnd());
	note("The lead returned a correlated 1:1 result; the room saw only coordination.");

	heading("Verify the room and the journal");
	const history = await readRoom("ollama-requester", roomId);
	const statuses = [...new Set(history.map((m) => m.status).filter((s): s is string => s !== null))];
	note(`Room history: ${history.length} message(s); statuses = ${JSON.stringify(statuses)}.`);
	if (!statuses.includes("completed")) {
		throw new Error(`the room is missing a "completed" status: ${JSON.stringify(statuses)}`);
	}
	for (const message of history) {
		if (message.content.includes("4200") || message.content.includes("Pixel Partners")) {
			throw new Error(`payload leaked into the room: ${message.content}`);
		}
	}
	note("Payload isolation held: no amount, no vendor anywhere in the room.");
	const journal = join(home, "profiles/ollama-lead/activity.jsonl");
	if (!existsSync(journal)) {
		throw new Error(`no activity journal at ${journal}`);
	}
	const lines = readFileSync(journal, "utf8").trim().split("\n").length;
	note(`The lead's activity journal has ${lines} entries (thinking traces included).`);

	heading("The room stays yours");
	if (process.env.DEMO_ARCHIVE === "1") {
		agxSync("ollama-requester", ["--json", "room", "close", roomId]);
		note(
			"kind:9002 accepted — the room is settled, read-only, never deleted." +
				" (Note: the Buzz app hides archived rooms, so you lose sight of it.)",
		);
	} else {
		// Default: the human keeps access after the job. The room's history is
		// complete and live; settle it by hand whenever you are done.
		note("The room stays ACTIVE — your access as a human viewer continues (deep link above).");
		note(`Settle it when you are done: npx agx --profile ollama-requester room close ${roomId}`);
		note("(Run with DEMO_ARCHIVE=1 to have the flow archive and settle the room itself.)");
	}

	say("");
	say("Flow complete.");
}

main()
	.then(async () => {
		await cleanup();
		await removeHome();
		process.exit(0);
	})
	.catch(async (error) => {
		console.error(`\nFLOW FAILED: ${error instanceof Error ? error.message : String(error)}`);
		// The serve logs hold the real handler error (the peer only ever sees
		// "handler failed"); dump them before anything is torn down.
		dumpServeLogs();
		await cleanup();
		await removeHome();
		process.exit(1);
	});
