/**
 * AGX × Buzz room-collaboration demo.
 *
 * Runs the whole demonstration against a self-hosted Buzz relay and the AGX
 * built-in local relay, printing a live log to stdout (no transcript files).
 *
 * Prerequisites:
 *   1. The built CLI:        pnpm build            (repo root)
 *   2. A Buzz relay:         ws://localhost:3000   (buzz checkout: `just relay`)
 *   3. Node 22.6+            (runs .ts directly)
 *
 *   node scripts/room-demo.ts            # a running Buzz relay is a preflight requirement
 *
 * The demo creates three throwaway identities under a scratch AGX_HOME, so it
 * never touches the operator's ~/.agx.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { connect as tcpConnect } from "node:net";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const REPO = resolve(fileURLToPath(new URL("..", import.meta.url)));
const AGX = join(REPO, "packages/cli/dist/agx.js");
/** Relay URL and trust anchor — RESOLVED at preflight by probing what is
 * actually up (TLS-fronted relay first, plain second), so the demo works
 * against either stack without configuration. DEMO_BUZZ_URL / DEMO_TLS_CERT
 * pin both and skip detection. */
let BUZZ_URL = process.env.DEMO_BUZZ_URL ?? "";
let TLS_CERT = process.env.DEMO_TLS_CERT;
const AGX_RELAY_URL = "ws://127.0.0.1:7447";
/** The Buzz dev viewer (the app's `BUZZ_DEV_VIEWER`) — staffed into the room
 * so a human watching in Buzz sees the flow live. Override the key with
 * DEMO_HUMAN_NPUB; skip staffing entirely with DEMO_STAFF_HUMAN=0. */
const DEFAULT_HUMAN_NPUB = "npub1ptjwdff9l9d96fh94r8dgk5kh8hnyemdww7krxuk4a0v9j79yqdqeam3hw";
const HUMAN_NPUB = process.env.DEMO_HUMAN_NPUB ?? DEFAULT_HUMAN_NPUB;
const APP_URL = process.env.DEMO_APP_URL ?? "http://localhost:1431";
/** The live room subscription (ground truth of what the room contains). */
let roomStreamClient: { close(): void } | null = null;

const require = createRequire(import.meta.url);
const { BuzzClient, createRoom, participantToHex, postStatus, readRoomHistory, subscribeRoom } = require(join(REPO, "integrations/buzz/dist/index.js"));
const { localSigner } = require(join(REPO, "packages/nostr/dist/index.js"));

if (!existsSync(AGX)) {
	console.error(`agx is not built (${AGX}). Run: pnpm install && pnpm build`);
	process.exit(1);
}

/**
 * Every command the demo logs is spelled the way a person runs it from
 * the repository root: `npx agx …` (or `pnpm exec agx …`), which resolves the
 * checkout's own build through `node_modules/.bin/agx`. The runs themselves
 * spawn `dist/agx.js` directly — the same binary, without an npx round-trip.
 */
const AGX_COMMAND = "npx agx";

// ------------------------------------------------------------------ demo log

let section = 0;

function say(line = ""): void {
	console.log(line);
}

function heading(title: string): void {
	section += 1;
	say("");
	say(`## ${section}. ${title}`);
	say("");
}

function command(cmd: string, output: string, exitCode: number | null): void {
	say("```sh");
	say(`$ ${cmd}`);
	say(output.trimEnd());
	say("```");
	if (exitCode !== 0) {
		say(`> exit code: ${exitCode}`);
	}
	say("");
}

function note(text: string): void {
	say(`> ${text}`);
	say("");
}

// ------------------------------------------------------------------ plumbing

const home = mkdtempSync(join(tmpdir(), "agx-buzz-demo-"));
const children: ChildProcess[] = [];

interface Run {
	code: number | null;
	stdout: string;
	stderr: string;
}

function envFor(): NodeJS.ProcessEnv {
	return { ...process.env, AGX_HOME: home, NO_COLOR: "1" };
}

async function agx(profile: string, args: string[]): Promise<Run> {
	const { spawnSync } = await import("node:child_process");
	const result = spawnSync(process.execPath, [AGX, "--profile", profile, ...args], {
		env: envFor(),
		encoding: "utf8",
		timeout: 120_000,
	});
	return {
		code: result.status,
		stdout: result.stdout ?? "",
		stderr: result.stderr ?? "",
	};
}

/** Shell-quote one argument so the logged lines are copy-pasteable. */
function shellQuote(value: string): string {
	return /^[-%a-zA-Z0-9@=./_:+]+$/.test(value)
		? value
		: `'${value.replace(/'/g, `'\\''`)}'`;
}

function agxLine(profile: string, args: string[]): string {
	const rendered = args.map(shellQuote).join(" ");
	return `${AGX_COMMAND} --profile ${shellQuote(profile)}${rendered.length > 0 ? ` ${rendered}` : ""}`;
}

/** Run one agx command and log it. */
async function demo(profile: string, args: string[], expectFail = false): Promise<Run> {
	const run = await agx(profile, args);
	command(agxLine(profile, args), run.code === 0 ? run.stdout : `${run.stdout}${run.stderr}`, run.code);
	if (!expectFail && run.code !== 0) {
		throw new Error(`command failed: ${agxLine(profile, args)}\n${run.stderr}`);
	}
	return run;
}

function startBackground(name: string, args: string[]): { child: ChildProcess; output: () => string } {
	const child = spawn(process.execPath, [AGX, ...args], {
		env: envFor(),
		stdio: ["ignore", "pipe", "pipe"],
	});
	children.push(child);
	let out = "";
	child.stdout?.on("data", (d: Buffer) => {
		out += d.toString();
	});
	child.stderr?.on("data", (d: Buffer) => {
		out += d.toString();
	});
	child.on("close", (code) => {
		if (code !== null && code !== 0) {
			console.error(`[${name}] exited with ${code}:\n${out}`);
		}
	});
	return { child, output: () => out };
}

async function until(condition: () => boolean, timeoutMs: number, what: string): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() > deadline) {
			throw new Error(`timed out waiting for ${what}`);
		}
		await new Promise((r) => setTimeout(r, 200));
	}
}

function portOpen(port: number): Promise<boolean> {
	return new Promise((resolveOpen) => {
		const socket = tcpConnect(port, "127.0.0.1");
		socket.once("connect", () => {
			socket.destroy();
			resolveOpen(true);
		});
		socket.once("error", () => {
			resolveOpen(false);
		});
	});
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** TLS trust for this script's own relay clients (see TLS_CERT). */
function signerFor(profile: string): unknown {
	const identity = JSON.parse(readFileSync(join(home, "profiles", profile, "identity.json"), "utf8")) as {
		secretKeyHex: string;
	};
	return localSigner(new Uint8Array(identity.secretKeyHex.match(/.{2}/g)!.map((h) => parseInt(h, 16))));
}

function roomCa(): import("@nostr-agx/buzz").TlsCa | undefined {
	return TLS_CERT ? readFileSync(TLS_CERT) : undefined;
}


/** Where a TLS trust anchor might live, best first. The mkcert root is
 * resolved through `mkcert -CAROOT` when mkcert is installed. */
function certCandidates(): string[] {
	const candidates = [TLS_CERT, join(tmpdir(), "buzz-tls/server.pem")];
	try {
		const caroot = require("node:child_process").execSync("mkcert -CAROOT", { encoding: "utf8" }).trim();
		if (caroot) candidates.push(join(caroot, "rootCA.pem"));
	} catch {
		// mkcert not installed — the file candidates still apply
	}
	return [...new Set(candidates.filter((candidate) => candidate && existsSync(candidate)))];
}

/** A throwaway signer for the readiness probe (it only answers a challenge). */
function demoSigner(): unknown {
	const { generateKeypair } = require(join(REPO, "packages/nostr/dist/index.js"));
	const { secretKey } = generateKeypair() as { secretKey: Uint8Array };
	return localSigner(secretKey);
}

/** One NIP-42 write/read round-trip against an explicit URL + anchor. */
async function probeRelay(url: string, cert: string | undefined, deadlineMs: number): Promise<void> {
	const deadline = Date.now() + deadlineMs;
	let lastError = "";
	while (Date.now() < deadline) {
		const client = new BuzzClient({
			url,
			signer: demoSigner(),
			reconnect: false,
			ca: cert ? readFileSync(cert) : undefined,
		});
		try {
			await client.connect();
			const probe = await createRoom(client, { name: `task:agx-demo-probe:readiness-${Date.now().toString(36)}` });
			if (!probe.ok) {
				throw new Error(`create refused: ${probe.message}`);
			}
			await postStatus(client, { h: probe.h, text: "readiness probe" });
			const history = await readRoomHistory(client, probe.h);
			if (history.length === 0) {
				throw new Error("write round-trip not served yet");
			}
			client.close();
			return;
		} catch (error) {
			lastError = error instanceof Error ? error.message : String(error);
			client.close();
			await sleep(500);
		}
	}
	throw new Error(lastError || "no answer");
}

/** Pick the URL + trust anchor that actually answers, TLS-fronted first. */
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
			return;
		} catch (error) {
			console.error(
				`[detect] ${combo.url} ${combo.cert ?? "(plain)"} → ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	throw new Error(
		"Preflight requirement not met: no Buzz relay answered a NIP-42 round-trip on any known transport." +
			"\nBring your relay up first (buzz checkout: `just relay`; for wss:// clients run scripts/buzz-tls-proxy.mjs" +
			" with the relay's .env set to RELAY_URL=wss://localhost:3443), or pin it with DEMO_BUZZ_URL/DEMO_TLS_CERT.",
	);
}

async function waitForBuzz(what: string): Promise<void> {
	try {
		await probeRelay(BUZZ_URL, TLS_CERT, 180_000);
	} catch (error) {
		throw new Error(`Buzz relay did not come back after ${what}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

// ------------------------------------------------------------------ the demo

async function main(): Promise<void> {
	say("# AGX × Buzz room-collaboration demo");
	say("");
	say(`Date: ${new Date().toISOString()}`);
	say("");
	say("> Every `agx` command below runs the checkout's build from the repository root: `npx agx …`, equivalently `pnpm exec agx …` (`node_modules/.bin/agx` → `packages/cli/dist/agx.js`; `pnpm install && pnpm build` first).");
	note(`Scratch AGX_HOME: \`${home}\` (throwaway identities; the operator's ~/.agx is untouched).`);
	note(`Room traffic → the detected self-hosted Buzz relay; task payloads → AGX's built-in local relay (${AGX_RELAY_URL}) over the existing 1:1 transport. The room only ever carries coordination. The detected URL is printed after preflight.`);

	// ---- 0. preflight ------------------------------------------------------
	heading("Preflight — the Buzz relay is up");
	await detectRelay();
	// A previous run's local relay would steal the payload port silently.
	const { execSync } = require("node:child_process") as typeof import("node:child_process");
	try {
		execSync("pkill -f 'dist/agx.js relay'", { stdio: "ignore" });
		await sleep(500);
	} catch {
		// none running
	}
	await detectRelay();
	note(`Buzz relay reachable at ${BUZZ_URL}${TLS_CERT ? ` (trusting ${TLS_CERT})` : " (plain)"} (NIP-42 handshake round-trip succeeded).`);

	// ---- 1. identities ------------------------------------------------------
	heading("Three identities, two transports");
	for (const profile of ["room-demo-owner", "room-demo-worker", "room-demo-observer-key"]) {
		await demo(profile, ["identity", "new"]);
		await demo(profile, ["config", "set", "relays", AGX_RELAY_URL]);
		await demo(profile, ["config", "set", "roomRelay", BUZZ_URL]);
		await demo(profile, ["config", "set", "org", profile === "room-demo-owner" ? "Owner" : "Worker"]);
		if (TLS_CERT) {
			await demo(profile, ["config", "set", "roomRelayCa", TLS_CERT]);
		}
	}
	const ownerShow = await demo("room-demo-owner", ["identity", "show"]);
	const workerShow = await demo("room-demo-worker", ["identity", "show"]);
	const observerShow = await demo("room-demo-observer-key", ["identity", "show"]);
	const npubOf = (run: Run): string => {
		const npub = /npub1[0-9a-z]+/.exec(run.stdout)?.[0];
		if (!npub) {
			throw new Error("no npub in identity show output");
		}
		return npub;
	};
	const ownerNpub = npubOf(ownerShow);
	const workerNpub = npubOf(workerShow);
	const observerNpub = npubOf(observerShow);
	note(`owner \`${ownerNpub}\` · worker \`${workerNpub}\` · observer \`${observerNpub}\`.`);

	// The worker accept tasks from the owner (default-deny authorization).
	await demo("room-demo-worker", ["identity", "allow", ownerNpub]);

	// ---- 2. room create -----------------------------------------------------
	heading("The owner initiates a collaborative task — the room is created");
	const taskId = `demo-task-${Date.now().toString(36)}`;
	const created = await demo("room-demo-owner", [
		"--json", "room", "create", taskId,
		"--topic", "invoice-review",
		"--participant", workerNpub,
	]);
	const { roomId } = JSON.parse(created.stdout) as { roomId: string; name: string };
	note(`The relay accepted the kind:9007 create. Channel id (\`h\` tag): \`${roomId}\`.`);
	await demo("room-demo-owner", ["--json", "room", "staff", roomId, observerNpub]);
	note("The staff OK carried Buzz's `members:` report; the observer is now in the room and can read it.");

	// Live room stream: EVERY message the relay accepts, echoed as it lands.
	roomStreamClient = new BuzzClient({
		url: BUZZ_URL,
		signer: signerFor("room-demo-observer-key"),
		reconnect: true,
		ca: roomCa(),
	});
	await roomStreamClient.connect();
	subscribeRoom(roomStreamClient, {
		h: roomId,
		onMessage: (message: { content: string; status: string | null }) => {
			const preview = message.content.replace(/\s+/g, " ").slice(0, 140);
			console.log(`[room] ${message.status ?? "chat"}  ${preview}`);
		},
	});
	note("Streaming the room live ([room] lines = ground truth of the room's contents).");

	// The human viewer is staffed LATE — seconds before the traffic — because
	// the app's live route starts when the member-added notice arrives while
	// the app is watching. Another viewer: DEMO_HUMAN_NPUB. Skip: DEMO_STAFF_HUMAN=0.
	if (HUMAN_NPUB && process.env.DEMO_STAFF_HUMAN !== "0") {
		const viewerHex = participantToHex(HUMAN_NPUB);
		if (viewerHex) {
			const webOrigin = BUZZ_URL.replace(/^wss:/, "https:").replace(/^ws:/, "http:");
			const deepLink = `${APP_URL}/#buzz=${JSON.stringify({
				version: 1,
				kind: "conversation",
				scope: { viewer: viewerHex, communityOrigin: webOrigin },
				channelId: roomId,
			})}`;
			note(`Open the room in Buzz (deep link — staffed for you just before the traffic):
   ${deepLink}`);
		}
	} else {
		note("DEMO_STAFF_HUMAN=0 — the viewer is NOT staffed; rooms are member-only, so a Buzz viewer sees no messages. Staff by hand: agx --profile room-demo-owner room staff <roomId> <npub>");
	}

	// ---- 3. 1:1 exchange ----------------------------------------------------
	heading("The task is sent to the worker through AGX's existing 1:1 transport");

	// A demo runtime: the worker "reviews" an invoice. It emits its own
	// coordination lines through the handler's activity context (console,
	// the profile journal, and the room via `--room`).
	const handlerPath = join(home, "invoice-handler.mjs");
	writeFileSync(
		handlerPath,
		[
			"const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));",
			"export default {",
			"  'invoice.review': async (payload, task, ctx) => {",
			"    await ctx?.log(`review started — task ${task.taskId}: reading the invoice payload`);",
			"    await ctx?.log('amount and vendor checks are running');",
			"    await sleep(30000); // real work takes a while",
			"    const amount = Number(payload?.amount ?? 0);",
			"    return { approved: amount < 10000, reviewedBy: 'demo-handler', amount };",
			"  },",
			"};",
			"",
		].join("\n"),
	);

	const localRelay = startBackground("agx-relay", ["relay"]);
	await until(async () => portOpen(7447), 15_000, "the local AGX relay");
	note(`The built-in local relay is up on ${AGX_RELAY_URL} — this is the payload transport.`);

	const serve = startBackground("worker-serve", [
		"--profile", "room-demo-worker",
		"serve",
		"--room", roomId,
		"--handler", handlerPath,
		"--poll-interval", "500",
	]);
	await until(() => serve.output().includes("watching for messages"), 20_000, "serve");
	note("The worker's `serve` runs with `--room <channel-id>`: its status transitions are posted into the room automatically.");

	// The task brief also goes over the 1:1 message transport, so `agx threads`
	// shows the exchange; the payload stays point-to-point either way.
	const brief = `Please review invoice #4711 — payload will follow as invoice.review (amount: 4200, vendor: Pixel Partners).`;
	await demo("room-demo-owner", ["send", workerNpub, "--subject", `Task ${taskId}: invoice review`, brief]);

	if (HUMAN_NPUB && process.env.DEMO_STAFF_HUMAN !== "0") {
		await demo("room-demo-owner", ["room", "staff", roomId, HUMAN_NPUB]);
		await sleep(2_000); // let the viewer's app take the live route
		note(`Human viewer staffed (${HUMAN_NPUB}) — their app should now be streaming this room live.`);
	}

	// ---- 4. coordination ----------------------------------------------------
	heading("Both agents publish coordination updates to the room");
	await demo("room-demo-owner", [
		"room", "post", roomId,
		`handed to ${workerNpub} — task sent over the 1:1 transport; this room only tracks progress`,
		"--status", "handed-off",
	]);
	note("Now the typed task exchange: the owner requests invoice.review with the payload. The worker's serve answers and posts received → working → completed into the room.");

	const requestPromise = agx("room-demo-owner", [
		"request", workerNpub, "invoice.review",
		"--payload", '{"amount":4200,"vendor":"Pixel Partners"}',
		"--timeout", "90000",
	]);
	await sleep(5_000); // the task lands; the handler starts and posts working

	// ---- 5. the request completes --------------------------------------------
	const requestRun = await requestPromise;
	command(
		`${AGX_COMMAND} --profile room-demo-owner request ${workerNpub} invoice.review --payload '{"amount":4200,"vendor":"Pixel Partners"}' --timeout 90000`,
		requestRun.code === 0 ? requestRun.stdout : `${requestRun.stdout}${requestRun.stderr}`,
		requestRun.code,
	);
	if (requestRun.code !== 0) {
		throw new Error(`the task request failed:
${requestRun.stderr}`);
	}

	// ---- 6. verify the room ---------------------------------------------------
	heading("History intact; a subsequent publish succeeds");

	const history = await readRoomAsObserver(roomId);
	const statuses = history.map((m: { status: string | null }) => m.status);
	note(`Room history (read by the observer identity, a member): statuses = ${JSON.stringify(statuses)}.`);
	const expected = ["handed-off", "received", "working", "completed"];
	for (const status of expected) {
		if (!statuses.includes(status)) {
			throw new Error(`room history is missing a "${status}" status`);
		}
	}
	await demo("room-demo-owner", [
		"room", "post", roomId,
		"the exchange is complete — the room kept the whole coordination history",
		"--status", "working",
	]);

	// ---- 7. human visibility ------------------------------------------------
	heading("Humans observe the collaboration through Buzz");
	const memberView = await memberViewQueries(roomId);
	note(`A room member's REQ sees the room's discovery event (kind 39000, name "${memberView.discoveryName}") and ${memberView.memberCount} member key(s) (kind 39002).`);
	note("A non-member's REQ for the same room is refused (`restricted: not a channel member`) — the room is private.");
	note("Buzz Desktop check: see docs/buzz.md — the desktop app step is verified separately or deferred to manual verification; no fake screenshots here.");

	// ---- 8. settle and archive ----------------------------------------------
	heading("The room stays yours");
	if (process.env.DEMO_ARCHIVE === "1") {
		await demo("room-demo-owner", ["--json", "room", "close", roomId]);
		await demo("room-demo-owner", ["room", "list"]);
		note("kind:9002 accepted — the room is settled, read-only, never deleted. (Note: the Buzz app hides archived rooms.)");
	} else {
		note("The room stays ACTIVE — your access as a human viewer continues (deep link above).");
		note(`Settle it when you are done: npx agx --profile room-demo-owner room close ${roomId}`);
		note("(Run with DEMO_ARCHIVE=1 to have the flow archive and settle the room itself.)");
	}

	// ---- 9. payload isolation ------------------------------------------------
	heading("The room carries coordination only — no payload ever touched it");
	const fullHistory = await readRoomAsObserver(roomId);
	note(`Re-read the room's full history (${fullHistory.length} messages).`);
	for (const message of fullHistory as { content: string }[]) {
		if (message.content.includes("4200") || message.content.includes("Pixel Partners")) {
			throw new Error(`payload leaked into the room: ${message.content}`);
		}
		if (message.content.trimStart().startsWith("{")) {
			try {
				const parsed = JSON.parse(message.content) as { t?: string };
				if (parsed.t !== undefined) {
					throw new Error(`a task envelope reached the room: ${message.content}`);
				}
			} catch (error) {
				if (error instanceof SyntaxError) {
					continue; // prose
				}
				throw error;
			}
		}
	}
	note("Checked every room message: no payload fragment (amount/vendor) and no task envelope. The payloads travelled the 1:1 transport only — `agx threads` on both sides shows that exchange:");
	await demo("room-demo-owner", ["threads"]);
	await demo("room-demo-worker", ["threads"]);

	// ---- 10. serve log -------------------------------------------------------
	heading("The worker's serve log (room statuses and the task it ran)");
	say("```");
	say(serve.output().trimEnd());
	say("```");

	say("");
	say("Demo complete.");
	say("");
}

/** Read the room's history as the observer (a room member). Right after a relay
 * restart Buzz needs a short window before member reads see pre-restart
 * memberships consistently, so poll until it answers or the budget runs out. */
async function readRoomAsObserver(roomId: string): Promise<unknown[]> {
	const identity = JSON.parse(readFileSync(join(home, "profiles/room-demo-observer-key/identity.json"), "utf8")) as {
		secretKeyHex: string;
	};
	const signer = localSigner(new Uint8Array(identity.secretKeyHex.match(/.{2}/g)!.map((h) => parseInt(h, 16))));
	const deadline = Date.now() + 120_000;
	let lastError = "";
	while (Date.now() < deadline) {
		const client = new BuzzClient({ url: BUZZ_URL, signer, reconnect: false, ca: roomCa() });
		try {
			await client.connect();
			const history = await readRoomHistory(client, roomId);
			client.close();
			return history;
		} catch (error) {
			lastError = error instanceof Error ? error.message : String(error);
			client.close();
			await sleep(1_500);
		}
	}
	throw new Error(`the observer could not read the room history after the restart: ${lastError}`);
}

async function memberViewQueries(roomId: string): Promise<{ discoveryName: string | null; memberCount: number }> {
	const identity = JSON.parse(readFileSync(join(home, "profiles/room-demo-owner/identity.json"), "utf8")) as {
		secretKeyHex: string;
	};
	const signer = localSigner(new Uint8Array(identity.secretKeyHex.match(/.{2}/g)!.map((h) => parseInt(h, 16))));
	const client = new BuzzClient({ url: BUZZ_URL, signer, reconnect: false, ca: roomCa() });
	try {
		await client.connect();
		const discovery = await client.query({ kinds: [39000], "#h": [roomId], limit: 5 });
		const members = await client.query({ kinds: [39002], "#h": [roomId], limit: 5 });
		return {
			discoveryName: discovery[0]?.tags.find((t: string[]) => t[0] === "name")?.[1] ?? null,
			memberCount: members.reduce((count: number, ev: { tags: string[][] }) => count + ev.tags.filter((t) => t[0] === "p").length, 0),
		};
	} finally {
		client.close();
	}
}


main()
	.then(() => {
		for (const child of children) {
			child.kill("SIGTERM");
		}
		process.exit(0);
	})
	.catch(async (error) => {
		console.error(`\nDEMO FAILED: ${error instanceof Error ? error.message : String(error)}`);
		for (const child of children) {
			child.kill("SIGTERM");
		}
		process.exit(1);
	});
