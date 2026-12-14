import { createHmac } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { readdirSync, statSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { AgxClient, AgxPublicError, DEFAULT_CONTENT_TYPE, TASK_CONTENT_TYPE } from "@nostr-agx/core";
import { generateKeypair, localSigner, MAX_WRAP_BACKDATE_SEC, NostrTransport, toNpub } from "@nostr-agx/nostr";
import { nip19 } from "nostr-tools";
import { encrypt } from "nostr-tools/nip49";
import WebSocket from "ws";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { type RunningRelay, startRelay } from "../../relay/server.js";
import { agx, sandbox } from "../../test/helpers.js";
import { resolveProfileName } from "../config.js";
import { loadIdentity } from "../identity.js";
import { gatewayRequesterSeenPath, gatewayRequesterStatePath, gatewayTaskOperationsPath, profileDir, seenPath } from "../paths.js";
import { MESSAGES_FILE } from "../store/message-store.js";
import { AGX_CLI_VERSION } from "../version.js";
import { type RunningGateway, startGateway } from "./gateway.js";
import { TaskOperationStore } from "./idempotency.js";
import { createGatewayKey, revokeGatewayKey } from "./keys.js";
import { TaskEventStreams } from "./task-events.js";

/**
 * `agx gateway` end to end: a real gateway on a sandboxed profile, the CLI's
 * in-process relay, a real AGX peer, and a webhook receiver standing in for
 * n8n.
 */

let relay: RunningRelay;
let box: ReturnType<typeof sandbox>;
let gateway: RunningGateway;
let key: string;
let profile: string;

interface Received {
	headers: IncomingMessage["headers"];
	body: string;
	json: Record<string, unknown>;
}

/** A webhook: records each POST and answers with `answer`. */
async function webhook(
	answer: (event: Record<string, unknown>) => { status: number; body?: unknown } = () => ({ status: 200, body: {} }),
) {
	const received: Received[] = [];
	const server: Server = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			const body = Buffer.concat(chunks).toString("utf8");
			const json = JSON.parse(body) as Record<string, unknown>;
			received.push({ headers: req.headers, body, json });
			const { status, body: out } = answer(json);
			res.writeHead(status, { "content-type": "application/json" });
			res.end(out === undefined ? "" : JSON.stringify(out));
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/webhook`;
	servers.push(server);
	return { url, received };
}
const servers: Server[] = [];

/** A webhook that holds every request until the test answers it. */
async function heldWebhook() {
	const held: ServerResponse[] = [];
	const server: Server = createServer((req, res) => {
		req.resume();
		req.on("end", () => held.push(res));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	servers.push(server);
	return {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/webhook`,
		held,
		answer(index: number, body: unknown) {
			held[index].writeHead(200, { "content-type": "application/json" });
			held[index].end(JSON.stringify(body));
		},
	};
}

/** An AGX agent on the test relay. */
async function peer(options: ConstructorParameters<typeof AgxClient>[0] extends infer O ? Partial<O> : never = {}) {
	const { secretKey, publicKey } = generateKeypair();
	const transport = await NostrTransport.create({
		signer: localSigner(secretKey),
		relays: [`ws://127.0.0.1:${relay.port}`],
		ws: WebSocket,
	});
	const client = new AgxClient({ transport, startCursor: Math.floor(Date.now() / 1000) - 60, ...options });
	clients.push(client);
	return { client, transport, publicKey, npub: toNpub(publicKey) };
}
const clients: AgxClient[] = [];

function api(path: string, init: RequestInit & { key?: string | null } = {}) {
	const { key: given, ...rest } = init;
	const auth = given === undefined ? key : given;
	return fetch(`${gateway.url}${path}`, {
		...rest,
		headers: {
			"content-type": "application/json",
			...(auth ? { authorization: `Bearer ${auth}` } : {}),
			...rest.headers,
		},
	});
}

/** True when `text` holds any 10-character stretch of the key's data part (not the constant `nsec1`), in any case. */
function leaksKey(text: string, key: string): boolean {
	const data = key.toLowerCase().slice(5);
	const lower = text.toLowerCase();
	for (let i = 0; i + 10 <= data.length; i++) {
		if (lower.includes(data.slice(i, i + 10))) {
			return true;
		}
	}
	return false;
}

async function json(res: Response): Promise<Record<string, unknown>> {
	return (await res.json()) as Record<string, unknown>;
}

async function readSse(
	res: Response,
	client: AgxClient,
	until: (text: string) => boolean,
): Promise<string> {
	if (!res.body) {
		throw new Error("SSE response has no body");
	}
	const reader = res.body.getReader();
	const reading = (async () => {
		const decoder = new TextDecoder();
		const deadline = Date.now() + 10_000;
		let text = "";
		try {
			while (!until(text)) {
				if (Date.now() > deadline) {
					throw new Error(`SSE did not reach expected state: ${text}`);
				}
				const { done, value } = await reader.read();
				if (done) {
					break;
				}
				text += decoder.decode(value, { stream: true });
			}
			return text;
		} finally {
			await reader.cancel().catch(() => undefined);
		}
	})();
	return pumping(reading, client);
}

/** Read one SSE connection in steps, keeping it open between them. */
function sseConnection(res: Response) {
	if (!res.body) {
		throw new Error("SSE response has no body");
	}
	const reader = res.body.getReader();
	const decoder = new TextDecoder();
	let text = "";
	let ended = false;
	const read = (client: AgxClient, until: (text: string) => boolean) =>
		pumping(
			(async () => {
				const deadline = Date.now() + 10_000;
				while (!ended && !until(text)) {
					const remaining = deadline - Date.now();
					if (remaining <= 0) {
						await reader.cancel().catch(() => undefined);
						throw new Error(`SSE did not reach expected state: ${text}`);
					}
					let timer: ReturnType<typeof setTimeout> | undefined;
					const chunk = await Promise.race([
						reader.read(),
						new Promise<null>((resolve) => {
							timer = setTimeout(() => resolve(null), remaining);
						}),
					]).finally(() => clearTimeout(timer));
					if (chunk === null) {
						continue;
					}
					if (chunk.done) {
						ended = true;
						break;
					}
					text += decoder.decode(chunk.value, { stream: true });
				}
				return text;
			})(),
			client,
		);
	return {
		readUntil: read,
		/** Read until the server ends the connection; fails if it never does. */
		readToEnd: async (client: AgxClient) => {
			const all = await read(client, () => false);
			if (!ended) {
				throw new Error(`SSE connection did not end: ${all}`);
			}
			return all;
		},
	};
}

/** Pump `client` until `promise` settles. */
async function pumping<T>(promise: Promise<T>, client: AgxClient): Promise<T> {
	let settled = false;
	const watched = promise.finally(() => {
		settled = true;
	});
	watched.catch(() => undefined);
	while (!settled) {
		await client.pump();
		await new Promise((r) => setTimeout(r, 150));
	}
	return watched;
}

/** What the slowest tests may wait for the relay, the gateway and a webhook in
 * turn. The 20 s `waitFor` default and a 25 s request limit ran out when other
 * work held the CPU: one request has to outlast a whole test script. */
const SHARED_MACHINE_MS = 60_000;

async function waitFor<T>(check: () => T | undefined | false, timeoutMs = 20_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = check();
		if (value) {
			return value;
		}
		if (Date.now() > deadline) {
			throw new Error("waitFor: condition not met in time");
		}
		await new Promise((r) => setTimeout(r, 100));
	}
}

async function waitForPeer<T>(check: () => T | undefined | false, client: AgxClient, timeoutMs = 20_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = check();
		if (value) {
			return value;
		}
		if (Date.now() > deadline) {
			throw new Error("waitForPeer: condition not met in time");
		}
		await client.pump();
		await new Promise((r) => setTimeout(r, 100));
	}
}

function verify(received: Received, secret: string): boolean {
	const timestamp = String(received.headers["x-agx-timestamp"]);
	const expected = `v1=${createHmac("sha256", secret).update(`${timestamp}.${received.body}`).digest("hex")}`;
	return received.headers["x-agx-signature"] === expected;
}

async function subscribe(body: Record<string, unknown>) {
	const res = await api("/v1/subscriptions", { method: "POST", body: JSON.stringify(body) });
	expect(res.status).toBe(201);
	return (await res.json()) as { id: string; secret: string };
}

/** One task per webhook at a time, so a test can make one wait its turn. */
function gatewayOptions() {
	return { profile, port: 0, pollIntervalMs: 200, deliveryRetryDelaysMs: [100], maxTasksPerWebhook: 1, taskSseHeartbeatMs: 50 };
}

async function backgroundTask(id: string) {
	const res = await api(`/v1/tasks/${id}`);
	expect(res.status).toBe(200);
	return json(res);
}

async function settledBackgroundTask(id: string, client: AgxClient) {
	return pumping((async () => {
		for (let attempt = 0; attempt < 100; attempt++) {
			const view = await backgroundTask(id);
			if (view.status === "completed" || view.status === "failed") {
				return view;
			}
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
		throw new Error(`Background task ${id} did not settle`);
	})(), client);
}

beforeAll(async () => {
	box = sandbox();
	relay = await startRelay({ port: 0 });
	expect((await agx("identity", "new")).code).toBe(0);
	expect((await agx("config", "set", "relays", `ws://127.0.0.1:${relay.port}`)).code).toBe(0);
	profile = resolveProfileName();
	key = createGatewayKey(profile, "test").key;
	gateway = await startGateway(gatewayOptions());
}, 30_000);

afterEach(async () => {
	for (const client of clients.splice(0)) {
		await client.stop();
	}
});

afterAll(async () => {
	await gateway?.close();
	for (const server of servers) {
		server.closeAllConnections();
		server.close();
	}
	await relay?.close();
	box?.restore();
});

describe("agx gateway: authentication", () => {
	it("answers health without a key, and nothing else", async () => {
		// Healthy once a poll has finished.
		let health: Response | undefined;
		for (let i = 0; i < 50 && health?.status !== 200; i++) {
			health = await api("/v1/health", { key: null });
			if (health.status !== 200) {
				await new Promise((r) => setTimeout(r, 100));
			}
		}
		expect(health?.status).toBe(200);
		expect(await json(health as Response)).toMatchObject({ ok: true, allRelaysAnswering: true, version: AGX_CLI_VERSION });
		const missing = await api("/v1/identity", { key: null });
		expect(missing.status).toBe(401);
		expect(missing.headers.get("www-authenticate")).toContain("Bearer");
		expect((await api("/v1/identity", { key: "agxg_wrong" })).status).toBe(401);
		const ok = await api("/v1/identity");
		expect(ok.status).toBe(200);
		expect(await json(ok)).toMatchObject({ npub: gateway.npub, relays: [`ws://127.0.0.1:${relay.port}`] });
	});

	it("refuses a key once it is revoked, while running", async () => {
		const created = await agx("gateway", "key", "new", "--label", "short-lived", "--json");
		expect(created.code).toBe(0);
		const { id, key: shortLived } = JSON.parse(created.stdout.slice(created.stdout.indexOf("{"))) as { id: string; key: string };
		expect((await api("/v1/identity", { key: shortLived })).status).toBe(200);
		const listed = await agx("gateway", "key", "list", "--json");
		expect(listed.stdout).toContain(id);
		expect(listed.stdout).not.toContain(shortLived);
		expect((await agx("gateway", "key", "revoke", id)).code).toBe(0);
		expect((await api("/v1/identity", { key: shortLived })).status).toBe(401);
	});
});

describe("agx gateway: outbound", () => {
	it("requests a task from another agent and returns its result", async () => {
		const reviewer = await peer({ authorize: "accept-all" });
		reviewer.client.handle("invoice.review", (task) => ({ approved: (task.payload as { amount: number }).amount < 100 }));
		const call = api("/v1/tasks", {
			method: "POST",
			body: JSON.stringify({ peer: reviewer.npub, capability: "invoice.review", payload: { amount: 42 }, timeoutSec: 20 }),
		});
		const res = await pumping(call, reviewer.client);
		expect(res.status).toBe(200);
		expect(await json(res)).toEqual({
			peer: reviewer.npub,
			capability: "invoice.review",
			status: "completed",
			output: { approved: true },
		});
	}, 30_000);

	it("reports interactive input as unsupported instead of a task failure", async () => {
		const reviewer = await peer({ authorize: "accept-all" });
		reviewer.client.handle("invoice.approve", async (_task, ctx) =>
			ctx.requestInput({ prompt: "Approve?" }),
		);
		await reviewer.client.start({ pollIntervalMs: 200, advertise: false });

		const res = await api("/v1/tasks", {
			method: "POST",
			body: JSON.stringify({
				peer: reviewer.npub,
				capability: "invoice.approve",
				timeoutSec: 20,
			}),
		});
		expect(res.status).toBe(422);
		expect(await json(res)).toMatchObject({
			error: {
				code: "input_required",
				message: `${reviewer.npub} requires interactive input to continue this task`,
			},
		});
	});

	it("explains a timeout as the probable missing allowlist entry", async () => {
		const stranger = await peer();
		const res = await api("/v1/tasks", {
			method: "POST",
			body: JSON.stringify({ peer: stranger.publicKey, capability: "x.y", timeoutSec: 2 }),
		});
		expect(res.status).toBe(504);
		const body = await json(res);
		expect(body.error).toMatchObject({ code: "timeout" });
		expect(String((body.error as { description: string }).description)).toContain("allowed this one");
	}, 15_000);

	it("refuses a secret key given as the agent, and neither repeats nor stores it", async () => {
		const nsec = nip19.nsecEncode(generateKeypair().secretKey);
		const leaks = (text: string) => leaksKey(text, nsec);
		const calls = [
			api("/v1/tasks", { method: "POST", body: JSON.stringify({ peer: nsec, capability: "x.y" }) }),
			api("/v1/tasks", {
				method: "POST",
				headers: { "idempotency-key": "secret-as-agent" },
				body: JSON.stringify({ peer: nsec, capability: "x.y", background: true }),
			}),
			api("/v1/messages", { method: "POST", body: JSON.stringify({ peer: nsec, text: "hello" }) }),
			api(`/v1/agents/${nsec}`),
		];
		for (const res of await Promise.all(calls)) {
			expect(res.status).toBe(400);
			const text = await res.text();
			expect(text).toContain("invalid_peer");
			expect(leaks(text)).toBe(false);
		}
		// Nothing the gateway wrote to its profile holds the key either.
		let scanned = 0;
		for (const entry of readdirSync(box.home, { recursive: true, encoding: "utf8" })) {
			const file = join(box.home, entry);
			let content: string;
			try {
				if (!statSync(file).isFile()) {
					continue;
				}
				content = readFileSync(file, "utf8");
			} catch (error) {
				// A temporary file the gateway renamed away between the listing and the read.
				if ((error as NodeJS.ErrnoException).code === "ENOENT") {
					continue;
				}
				throw error;
			}
			scanned += 1;
			expect(leaks(content), file).toBe(false);
		}
		expect(scanned).toBeGreaterThan(0);
	});

	it("does not repeat a secret key found in a request path, in an answer or in the gateway's log", async () => {
		const nsec = nip19.nsecEncode(generateKeypair().secretKey);
		const lines: string[] = [];
		await gateway.close();
		gateway = await startGateway({ ...gatewayOptions(), log: (line: string) => lines.push(line) });
		try {
			const calls = [
				api(`/v1/agents/${nsec}`, { method: "POST" }), // the wrong method for that route
				api(`/v1/agent/${nsec}`), // a typo in the route
				api(`/agents/${nsec}`, { key: null }), // outside /v1/, answered before any key is checked
				api(`/v1/subscriptions/${nsec}`),
				api(`/v1/subscriptions/${nsec}`, { method: "DELETE" }),
				api(`/v1/agents/${nsec}%zz`), // a bad percent escape: decoding it throws
				api(`/v1/agents/${nsec}`), // the route that is handled
			];
			for (const res of await Promise.all(calls)) {
				expect(res.status).toBeGreaterThanOrEqual(400);
				expect(leaksKey(await res.text(), nsec)).toBe(false);
			}
			// The log sink is live: the bad escape is the one answer the gateway writes to its log.
			expect(lines.some((line) => line.startsWith("API error"))).toBe(true);
			expect(leaksKey(lines.join("\n"), nsec)).toBe(false);
		} finally {
			await gateway.close();
			gateway = await startGateway(gatewayOptions());
		}
	}, 30_000);

	it("does not repeat an encrypted secret key (ncryptsec1…) given as the agent or found in a request path, in an answer, in the gateway's log or in its files", async () => {
		// A NIP-49 string made from a throwaway key (scrypt cost 2^4: fast, and no more real than the key).
		const ncryptsec = encrypt(generateKeypair().secretKey, "throwaway-password", 4);
		const lines: string[] = [];
		await gateway.close();
		gateway = await startGateway({ ...gatewayOptions(), log: (line: string) => lines.push(line) });
		try {
			const calls = [
				api("/v1/tasks", { method: "POST", body: JSON.stringify({ peer: ncryptsec, capability: "x.y" }) }),
				api("/v1/messages", { method: "POST", body: JSON.stringify({ peer: ncryptsec, text: "hello" }) }),
				api(`/v1/agents/${ncryptsec}`), // the route that is handled: 400 invalid_peer
				api(`/v1/agents/${ncryptsec}`, { method: "POST" }), // the wrong method for that route
				api(`/v1/agent/${ncryptsec}`), // a typo in the route
				api(`/agents/${ncryptsec}`, { key: null }), // outside /v1/, answered before any key is checked
				api(`/v1/subscriptions/${ncryptsec}`),
				api(`/v1/subscriptions/${ncryptsec}`, { method: "DELETE" }),
				api(`/v1/agents/${ncryptsec}%zz`), // a bad percent escape: decoding it throws
			];
			for (const res of await Promise.all(calls)) {
				expect(res.status).toBeGreaterThanOrEqual(400);
				expect(leaksKey(await res.text(), ncryptsec)).toBe(false);
			}
			// The log sink is live: the bad escape is the one answer the gateway writes to its log.
			expect(lines.some((line) => line.startsWith("API error"))).toBe(true);
			expect(leaksKey(lines.join("\n"), ncryptsec)).toBe(false);
			// Nothing the gateway wrote to its profile holds the key either.
			let scanned = 0;
			for (const entry of readdirSync(box.home, { recursive: true, encoding: "utf8" })) {
				const file = join(box.home, entry);
				let content: string;
				try {
					if (!statSync(file).isFile()) {
						continue;
					}
					content = readFileSync(file, "utf8");
				} catch (error) {
					// A temporary file the gateway renamed away between the listing and the read.
					if ((error as NodeJS.ErrnoException).code === "ENOENT") {
						continue;
					}
					throw error;
				}
				scanned += 1;
				expect(leaksKey(content, ncryptsec), file).toBe(false);
			}
			expect(scanned).toBeGreaterThan(0);
		} finally {
			await gateway.close();
			gateway = await startGateway(gatewayOptions());
		}
	}, 30_000);

	it("sends a message the peer can read, and bounds automated replies", async () => {
		const reader = await peer();
		const res = await api("/v1/messages", {
			method: "POST",
			body: JSON.stringify({ peer: reader.npub, text: "Invoice 1234 is approved.", contextId: 1234, autoDepth: 2 }),
		});
		expect(res.status).toBe(200);
		const sent = await json(res);
		expect(sent).toMatchObject({ contextId: "1234", autoDepth: 2, relaysAccepted: 1 });
		let msg: unknown;
		for (let i = 0; i < 40 && !msg; i++) {
			const { messages } = await reader.transport.poll({ since: 0 });
			msg = messages.find((m) => m.eventId === sent.eventId);
			if (!msg) {
				await new Promise((r) => setTimeout(r, 200));
			}
		}
		expect(msg).toMatchObject({ text: "Invoice 1234 is approved.", contextId: "1234", autoDepth: 2 });
		// Kept in the profile's history, as `agx send` keeps what it sends.
		const history = join(profileDir(profile), MESSAGES_FILE);
		await waitFor(() => existsSync(history) && readFileSync(history, "utf8").includes(String(sent.eventId)));

		const empty = await api("/v1/messages", {
			method: "POST",
			body: JSON.stringify({ peer: reader.npub, text: "automated", autoDepth: null }),
		});
		expect(empty.status).toBe(400);
		expect((await json(empty)).error).toMatchObject({ message: "Automated Reply Depth is empty" });
		const deep = await api("/v1/messages", {
			method: "POST",
			body: JSON.stringify({ peer: reader.npub, text: "automated", autoDepth: 9 }),
		});
		expect(deep.status).toBe(429);
		expect((await json(deep)).error).toMatchObject({ code: "loop_protection" });
	}, 30_000);

	it("reads an advertised card and checks a capability against it", async () => {
		const reviewer = await peer({ authorize: "accept-all", identity: { org: "Acme Finance" } });
		reviewer.client.handle("invoice.review", () => ({}));
		await reviewer.client.start({ pollIntervalMs: 0 });
		const res = await api(`/v1/agents/${reviewer.npub}?capability=invoice.review`);
		expect(res.status).toBe(200);
		expect(await json(res)).toMatchObject({
			npub: reviewer.npub,
			found: true,
			org: "Acme Finance",
			capabilities: ["invoice.review"],
			supportsCapability: true,
		});
	}, 30_000);

	it("runs one task for concurrent and completed idempotent retries", async () => {
		const reviewer = await peer({ authorize: "accept-all", maxConcurrentTasks: 4 });
		let runs = 0;
		let releaseFirst: () => void = () => undefined;
		reviewer.client.handle("invoice.idempotent", async () => {
			runs += 1;
			if (runs === 1) {
				await new Promise<void>((resolve) => {
					releaseFirst = resolve;
				});
			}
			return { run: runs };
		});
		const body = { peer: reviewer.npub, capability: "invoice.idempotent", payload: { amount: 42 }, timeoutSec: 20 };
		const call = () => api("/v1/tasks", {
			method: "POST",
			headers: { "idempotency-key": "invoice-42" },
			body: JSON.stringify(body),
		});
		const first = call();
		const concurrent = call();
		await waitForPeer(() => runs === 1, reviewer.client);
		releaseFirst();
		const responses = await pumping(Promise.all([first, concurrent]), reviewer.client);
		expect(responses.map((res) => res.status)).toEqual([200, 200]);
		const outputs = await Promise.all(responses.map(json));
		expect(outputs[0]).toMatchObject({ status: "completed", output: { run: 1 } });
		expect(outputs[1]).toEqual(outputs[0]);

		const reordered = { timeoutSec: 20, payload: { amount: 42 }, capability: "invoice.idempotent", peer: reviewer.npub };
		const replay = await api("/v1/tasks", {
			method: "POST",
			headers: { "idempotency-key": "invoice-42" },
			body: JSON.stringify(reordered),
		});
		expect(replay.status).toBe(200);
		expect(await json(replay)).toEqual(outputs[0]);
		const conflict = await api("/v1/tasks", {
			method: "POST",
			headers: { "idempotency-key": "invoice-42" },
			body: JSON.stringify({ ...body, payload: { amount: 43 } }),
		});
		expect(conflict.status).toBe(409);
		expect(await json(conflict)).toMatchObject({ error: { code: "idempotency_key_reused" } });
		expect(runs).toBe(1);

		const otherKey = createGatewayKey(profile, "other-credential").key;
		const otherCredential = await pumping(api("/v1/tasks", {
			method: "POST",
			key: otherKey,
			headers: { "idempotency-key": "invoice-42" },
			body: JSON.stringify(body),
		}), reviewer.client);
		expect(otherCredential.status).toBe(200);
		expect(await json(otherCredential)).toMatchObject({ output: { run: 2 } });
		expect(runs).toBe(2);
	}, 30_000);

	it("keeps an idempotent task alive when its first caller disconnects", async () => {
		const reviewer = await peer({ authorize: "accept-all", maxConcurrentTasks: 2 });
		let runs = 0;
		let release: () => void = () => undefined;
		reviewer.client.handle("invoice.disconnect", async () => {
			runs += 1;
			await new Promise<void>((resolve) => {
				release = resolve;
			});
			return { run: runs };
		});
		const body = JSON.stringify({ peer: reviewer.npub, capability: "invoice.disconnect", timeoutSec: 20 });
		const gone = new AbortController();
		const first = api("/v1/tasks", {
			method: "POST",
			headers: { "idempotency-key": "disconnect-1" },
			body,
			signal: gone.signal,
		});
		await waitForPeer(() => runs === 1, reviewer.client);
		gone.abort();
		await expect(first).rejects.toThrow();
		const retry = api("/v1/tasks", {
			method: "POST",
			headers: { "idempotency-key": "disconnect-1" },
			body,
		});
		release();
		const res = await pumping(retry, reviewer.client);
		expect(res.status).toBe(200);
		expect(await json(res)).toMatchObject({ status: "completed", output: { run: 1 } });
		expect(runs).toBe(1);
	}, 30_000);

	it("keeps the idempotency key when a peer's failure text reads like a local error", async () => {
		// The peer's own words: read as this gateway's "payload exceeds" error, they
		// would give a retryable 413, free the key, and a retry would send the task again.
		const reviewer = await peer({ authorize: "accept-all", maxConcurrentTasks: 2 });
		let runs = 0;
		reviewer.client.handle("invoice.peer-text", () => {
			runs += 1;
			throw new AgxPublicError("AGX request: encoded payload exceeds the transport size limit");
		});
		const call = (background: boolean) => api("/v1/tasks", {
			method: "POST",
			headers: { "idempotency-key": background ? "peer-text-background" : "peer-text" },
			body: JSON.stringify({ peer: reviewer.npub, capability: "invoice.peer-text", background, timeoutSec: 20 }),
		});
		const first = await pumping(call(false), reviewer.client);
		const retry = await pumping(call(false), reviewer.client);
		expect(runs).toBe(1);
		expect([first.status, retry.status]).toEqual([502, 502]);
		const failed = await json(first);
		expect(failed).toMatchObject({ error: { code: "task_failed" } });
		expect(await json(retry)).toEqual(failed);

		const accepted = await call(true);
		expect(accepted.status).toBe(202);
		const id = (await json(accepted)).id as string;
		const settled = await settledBackgroundTask(id, reviewer.client);
		expect(settled).toMatchObject({ id, status: "failed", error: { code: "task_failed" } });
		const backgroundRetry = await call(true);
		expect(backgroundRetry.status).toBe(202);
		expect(await json(backgroundRetry)).toEqual(settled);
		expect(runs).toBe(2);
	}, 30_000);

	it("frees the idempotency key when the payload is too large to send", async () => {
		const reviewer = await peer({ authorize: "accept-all" });
		let runs = 0;
		reviewer.client.handle("invoice.too-large", () => ({ run: ++runs }));
		const call = (payload: unknown) => api("/v1/tasks", {
			method: "POST",
			headers: { "idempotency-key": "too-large" },
			body: JSON.stringify({ peer: reviewer.npub, capability: "invoice.too-large", payload, timeoutSec: 20 }),
		});
		const tooLarge = await call({ notes: "x".repeat(40_000) });
		expect(tooLarge.status).toBe(413);
		expect(await json(tooLarge)).toMatchObject({ error: { code: "payload_too_large" } });
		// Nothing was sent, so the same key is free for the corrected request.
		const corrected = await pumping(call({ notes: "short" }), reviewer.client);
		expect(corrected.status).toBe(200);
		expect(await json(corrected)).toMatchObject({ status: "completed", output: { run: 1 } });
		expect(runs).toBe(1);
	}, 30_000);

	it("does not leak waiting slots when idempotency keys are invalid", async () => {
		const reviewer = await peer({ authorize: "accept-all" });
		reviewer.client.handle("invoice.invalid-key", () => ({ ok: true }));
		await gateway.close();
		gateway = await startGateway({ ...gatewayOptions(), maxTaskRequestsWaiting: 1 });
		try {
			for (const value of ["", "has space", "x".repeat(256)]) {
				const invalid = await api("/v1/tasks", {
					method: "POST",
					headers: { "idempotency-key": value },
					body: "{}",
				});
				expect(invalid.status).toBe(400);
				expect(await json(invalid)).toMatchObject({ error: { code: "invalid_idempotency_key" } });
			}
			const valid = await pumping(api("/v1/tasks", {
				method: "POST",
				body: JSON.stringify({ peer: reviewer.npub, capability: "invoice.invalid-key", timeoutSec: 20 }),
			}), reviewer.client);
			expect(valid.status).toBe(200);
		} finally {
			await gateway.close();
			gateway = await startGateway(gatewayOptions());
		}
	}, 30_000);

	it("releases a disconnected joiner's slot while the shared task keeps running", async () => {
		const reviewer = await peer({ authorize: "accept-all", maxConcurrentTasks: 2 });
		let runs = 0;
		let release: () => void = () => undefined;
		reviewer.client.handle("invoice.joiner-disconnect", async () => {
			runs += 1;
			await new Promise<void>((resolve) => {
				release = resolve;
			});
			return { run: runs };
		});
		await gateway.close();
		gateway = await startGateway({ ...gatewayOptions(), maxTaskRequestsWaiting: 2 });
		const call = (signal?: AbortSignal) => api("/v1/tasks", {
			method: "POST",
			headers: { "idempotency-key": "joiner-disconnect" },
			body: JSON.stringify({ peer: reviewer.npub, capability: "invoice.joiner-disconnect", timeoutSec: 20 }),
			signal,
		});
		try {
			const first = call();
			first.catch(() => undefined);
			await waitForPeer(() => runs === 1, reviewer.client);
			const gone = new AbortController();
			const joiner = call(gone.signal);
			await new Promise((resolve) => setTimeout(resolve, 250));
			gone.abort();
			await expect(joiner).rejects.toThrow();
			await new Promise((resolve) => setTimeout(resolve, 100));
			const rejoined = call();
			rejoined.catch(() => undefined);
			await new Promise((resolve) => setTimeout(resolve, 250));
			release();
			const responses = await pumping(Promise.all([first, rejoined]), reviewer.client);
			expect(responses.map((res) => res.status)).toEqual([200, 200]);
			const outputs = await Promise.all(responses.map(json));
			expect(outputs[0]).toMatchObject({ status: "completed", output: { run: 1 } });
			expect(outputs[1]).toEqual(outputs[0]);
			expect(runs).toBe(1);
		} finally {
			release();
			await gateway.close();
			gateway = await startGateway(gatewayOptions());
		}
	}, 30_000);

	it("restores completed and pending idempotent results after restart", async () => {
		const reviewer = await peer({ authorize: "accept-all", maxConcurrentTasks: 4 });
		let completedRuns = 0;
		reviewer.client.handle("invoice.saved", () => ({ run: ++completedRuns }));
		const body = { peer: reviewer.npub, capability: "invoice.saved", timeoutSec: 20 };
		const call = () => api("/v1/tasks", {
			method: "POST",
			headers: { "idempotency-key": "restart-complete" },
			body: JSON.stringify(body),
		});
		const first = await pumping(call(), reviewer.client);
		expect(first.status).toBe(200);
		expect(await json(first)).toMatchObject({ output: { run: 1 } });
		await gateway.close();
		gateway = await startGateway(gatewayOptions());
		const restored = await call();
		expect(restored.status).toBe(200);
		expect(await json(restored)).toMatchObject({ output: { run: 1 } });
		expect(completedRuns).toBe(1);

		let pendingRuns = 0;
		let release: () => void = () => undefined;
		reviewer.client.handle("invoice.unknown", async () => {
			pendingRuns += 1;
			await new Promise<void>((resolve) => {
				release = resolve;
			});
			return { run: pendingRuns };
		});
		// Long enough that the task cannot time out before the gateway stops, even on
		// a busy machine: a 504 here would end the test with no gateway running.
		const pendingBody = JSON.stringify({ peer: reviewer.npub, capability: "invoice.unknown", timeoutSec: 20 });
		const pending = api("/v1/tasks", {
			method: "POST",
			headers: { "idempotency-key": "restart-pending" },
			body: pendingBody,
		});
		pending.catch(() => undefined);
		await waitForPeer(() => pendingRuns === 1, reviewer.client);
		await gateway.close();
		const outcome = await pending.then(
			(res) => `answered ${res.status}`,
			() => "rejected",
		);
		// Restart before asserting: a failed assertion with the gateway stopped would
		// fail every test after this one with "fetch failed".
		gateway = await startGateway(gatewayOptions());
		expect(outcome).toBe("rejected");
		const retry = api("/v1/tasks", {
			method: "POST",
			headers: { "idempotency-key": "restart-pending" },
			body: pendingBody,
		});
		release();
		const recovered = await pumping(retry, reviewer.client);
		expect(recovered.status).toBe(200);
		expect(await json(recovered)).toMatchObject({ status: "completed", output: { run: 1 } });
		expect(pendingRuns).toBe(1);
	}, 45_000);

	it("recovers a task result published while the gateway was down", async () => {
		const reviewer = await peer({ authorize: "accept-all", maxConcurrentTasks: 2 });
		let runs = 0;
		let release: () => void = () => undefined;
		reviewer.client.handle("invoice.offline-result", async () => {
			runs += 1;
			await new Promise<void>((resolve) => {
				release = resolve;
			});
			return { run: runs, offline: true };
		});
		const body = JSON.stringify({ peer: reviewer.npub, capability: "invoice.offline-result", timeoutSec: 30 });
		const pending = api("/v1/tasks", {
			method: "POST",
			headers: { "idempotency-key": "restart-offline-result" },
			body,
		});
		pending.catch(() => undefined);
		await waitForPeer(() => runs === 1, reviewer.client);
		await gateway.close();
		await pending.catch(() => undefined);

		// Peer completes and publishes the result while the gateway is completely offline.
		release();
		await reviewer.client.tasksSettled();

		// Simulate a 30-minute outage before restart: main's `startCursor: nowSec()`
		// would poll from `now - MAX_WRAP_BACKDATE_SEC - 120`, missing wraps backdated
		// relative to the pre-outage cursor.
		const savedCursor = Math.floor(Date.now() / 1000) - 1800;
		writeFileSync(
			gatewayRequesterStatePath(profile),
			JSON.stringify({ version: 1, cursor: savedCursor }),
			"utf8",
		);
		const pollSinces: number[] = [];
		const origPoll = NostrTransport.prototype.poll;
		const pollSpy = vi.spyOn(NostrTransport.prototype, "poll").mockImplementation(function (
			this: NostrTransport,
			opts,
		) {
			pollSinces.push(opts.since);
			return origPoll.call(this, opts);
		});
		try {
			gateway = await startGateway(gatewayOptions());
			const retry = await api("/v1/tasks", {
				method: "POST",
				headers: { "idempotency-key": "restart-offline-result" },
				body,
			});
			expect(retry.status).toBe(200);
			expect(await json(retry)).toMatchObject({ status: "completed", output: { run: 1, offline: true } });
			expect(runs).toBe(1);
			expect(pollSinces.some((since) => since <= savedCursor - MAX_WRAP_BACKDATE_SEC - 120)).toBe(true);
			expect(existsSync(gatewayRequesterStatePath(profile))).toBe(true);
			expect(existsSync(gatewayRequesterSeenPath(profile))).toBe(true);
		} finally {
			pollSpy.mockRestore();
		}
	}, 45_000);

	it("keeps the idempotency key when a recovered task's peer failure text reads like a local error", async () => {
		// The recovered path's twin of the live-path test: read as this gateway's
		// "payload exceeds" error, the peer's words would give a retryable 413, free
		// the key, and a retry would send the task again.
		const reviewer = await peer({ authorize: "accept-all", maxConcurrentTasks: 2 });
		let runs = 0;
		let release: () => void = () => undefined;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		reviewer.client.handle("invoice.recovered.peer-text", async () => {
			runs += 1;
			await held;
			throw new AgxPublicError("AGX request: encoded payload exceeds the transport size limit");
		});
		const body = JSON.stringify({ peer: reviewer.npub, capability: "invoice.recovered.peer-text", timeoutSec: 20 });
		const call = () => api("/v1/tasks", {
			method: "POST",
			headers: { "idempotency-key": "recovered-peer-text" },
			body,
		});
		const pending = call();
		pending.catch(() => undefined);
		await waitForPeer(() => runs === 1, reviewer.client);
		await gateway.close();
		await expect(pending).rejects.toThrow();
		gateway = await startGateway(gatewayOptions());
		const rejoined = call();
		release();
		const recovered = await pumping(rejoined, reviewer.client);
		expect(recovered.status).toBe(502);
		const failed = await json(recovered);
		expect(failed).toMatchObject({ error: { code: "task_failed" } });
		const retry = await pumping(call(), reviewer.client);
		expect(retry.status).toBe(502);
		expect(await json(retry)).toEqual(failed);
		expect(runs).toBe(1);
	}, 45_000);

	it("returns a background handle before completion and its stored result after reconnect", async () => {
		const reviewer = await peer({ authorize: "accept-all", maxConcurrentTasks: 4 });
		let runs = 0;
		let release: () => void = () => undefined;
		reviewer.client.handle("invoice.background", async () => {
			runs += 1;
			await new Promise<void>((resolve) => {
				release = resolve;
			});
			return { run: runs };
		});
		const invalid = await api("/v1/tasks", {
			method: "POST",
			body: JSON.stringify({ peer: reviewer.npub, capability: "invoice.background", background: "yes" }),
		});
		expect(invalid.status).toBe(400);
		expect(await json(invalid)).toMatchObject({ error: { code: "invalid_request" } });
		expect(runs).toBe(0);

		const body = { peer: reviewer.npub, capability: "invoice.background", background: true, timeoutSec: 20 };
		const call = () => api("/v1/tasks", {
			method: "POST",
			headers: { "idempotency-key": "background-invoice-1" },
			body: JSON.stringify(body),
		});
		const acceptedResponse = await call();
		expect(acceptedResponse.status).toBe(202);
		const accepted = await json(acceptedResponse);
		const id = accepted.id as string;
		expect(accepted).toMatchObject({ id, status: "running" });
		expect(id).toMatch(/^task_[0-9a-f-]{36}$/);
		expect(await backgroundTask(id)).toMatchObject({ id, status: "running" });
		const otherKey = createGatewayKey(profile, "background-other-credential").key;
		expect((await api(`/v1/tasks/${id}`, { key: otherKey })).status).toBe(404);
		expect((await api("/v1/tasks/task_00000000-0000-0000-0000-000000000000")).status).toBe(404);

		await waitForPeer(() => runs === 1, reviewer.client);
		const duplicate = await call();
		expect(duplicate.status).toBe(202);
		expect(await json(duplicate)).toMatchObject({ id, status: "running" });
		expect(runs).toBe(1);
		release();
		const completed = await settledBackgroundTask(id, reviewer.client);
		expect(completed).toMatchObject({
			id,
			status: "completed",
			result: {
				peer: reviewer.npub,
				capability: "invoice.background",
				status: "completed",
				output: { run: 1 },
			},
		});
		expect(await backgroundTask(id)).toEqual(completed);
		const replay = await call();
		expect(replay.status).toBe(202);
		expect(await json(replay)).toEqual(completed);
		expect(runs).toBe(1);
	}, 30_000);

	it("streams working updates and replays the stored terminal result without rerunning", async () => {
		const reviewer = await peer({ authorize: "accept-all", maxConcurrentTasks: 2 });
		let runs = 0;
		let release: () => void = () => undefined;
		reviewer.client.handle("invoice.background.stream", async (_task, ctx) => {
			runs += 1;
			await ctx.report("reviewing");
			await new Promise<void>((resolve) => {
				release = resolve;
			});
			return { run: runs };
		});
		const acceptedResponse = await api("/v1/tasks", {
			method: "POST",
			body: JSON.stringify({ peer: reviewer.npub, capability: "invoice.background.stream", background: true, timeoutSec: 20 }),
		});
		expect(acceptedResponse.status).toBe(202);
		const id = (await json(acceptedResponse)).id as string;
		const otherKey = createGatewayKey(profile, "sse-other-credential").key;
		expect((await api(`/v1/tasks/${id}/events`, { key: otherKey })).status).toBe(404);
		expect((await api("/v1/tasks/task_00000000-0000-0000-0000-000000000000/events")).status).toBe(404);

		const liveResponse = await api(`/v1/tasks/${id}/events`);
		expect(liveResponse.status).toBe(200);
		expect(liveResponse.headers.get("content-type")).toContain("text/event-stream");
		expect(liveResponse.headers.get("cache-control")).toBe("no-store, no-transform");
		expect(liveResponse.headers.get("x-accel-buffering")).toBe("no");
		// `retry` is an SSE field in the stream body, not an HTTP header.
		expect(liveResponse.headers.get("retry")).toBeNull();
		const live = sseConnection(liveResponse);
		const early = await live.readUntil(
			reviewer.client,
			(text) => text.includes("event: working") && text.includes(": heartbeat"),
		);
		expect(early).toContain("retry: 1000\n");
		const workingId = /id: (\d+)\nevent: working/.exec(early)?.[1];
		expect(workingId).toMatch(/^\d+$/);
		expect(early).toContain('"message":"reviewing"');
		expect(early).not.toContain("event: completed");
		expect(await backgroundTask(id)).toMatchObject({ status: "running" });

		release();
		// The connection opened while the task ran sees the terminal event, once, and then ends.
		const liveEnd = await live.readToEnd(reviewer.client);
		expect(liveEnd.match(/event: completed/g)).toHaveLength(1);
		expect(liveEnd.indexOf("event: completed")).toBeGreaterThan(liveEnd.indexOf("event: working"));
		expect(liveEnd).toContain('"run":1');
		// A browser EventSource reconnects after the server ends the stream; once it
		// has the terminal event, 204 tells it to stop.
		const terminalId = /id: (\d+)\nevent: completed/.exec(liveEnd)?.[1];
		expect(terminalId).toBeDefined();
		const done = await api(`/v1/tasks/${id}/events`, {
			headers: { "last-event-id": String(terminalId) },
		});
		expect(done.status).toBe(204);
		expect(await done.text()).toBe("");
		const completed = await settledBackgroundTask(id, reviewer.client);
		expect(completed).toMatchObject({ status: "completed", result: { output: { run: 1 } } });
		const replayResponse = await api(`/v1/tasks/${id}/events`, {
			headers: { "last-event-id": String(workingId) },
		});
		const replay = await readSse(
			replayResponse,
			reviewer.client,
			(text) => text.includes("event: completed"),
		);
		expect(replay).not.toContain("event: working");
		expect(replay).toContain('"status":"completed"');
		expect(replay).toContain('"run":1');

		await gateway.close();
		gateway = await startGateway(gatewayOptions());
		const restoredResponse = await api(`/v1/tasks/${id}/events`, {
			headers: { "last-event-id": String(workingId) },
		});
		const restored = await readSse(
			restoredResponse,
			reviewer.client,
			(text) => text.includes("event: completed"),
		);
		expect(restored).toContain('"status":"completed"');
		expect(restored).toContain('"run":1');
		expect(runs).toBe(1);
	}, 45_000);

	it("refuses a third task stream for one credential until one closes", async () => {
		const reviewer = await peer({ authorize: "accept-all", maxConcurrentTasks: 2 });
		let release: () => void = () => undefined;
		let started = false;
		reviewer.client.handle("invoice.background.capped", async () => {
			started = true;
			await new Promise<void>((resolve) => {
				release = resolve;
			});
			return { ok: true };
		});
		await gateway.close();
		gateway = await startGateway({ ...gatewayOptions(), maxTaskStreamsPerCredential: 2 });
		const aborts: AbortController[] = [];
		const stream = (id: string) => {
			const abort = new AbortController();
			aborts.push(abort);
			return api(`/v1/tasks/${id}/events`, { signal: abort.signal });
		};
		let id: string | undefined;
		try {
			const accepted = await api("/v1/tasks", {
				method: "POST",
				body: JSON.stringify({ peer: reviewer.npub, capability: "invoice.background.capped", background: true, timeoutSec: 20 }),
			});
			expect(accepted.status).toBe(202);
			id = (await json(accepted)).id as string;
			await waitForPeer(() => started, reviewer.client);
			expect((await stream(id)).status).toBe(200);
			expect((await stream(id)).status).toBe(200);
			const refused = await stream(id);
			expect(refused.status).toBe(429);
			expect(refused.headers.get("retry-after")).toBe("5");
			expect(await json(refused)).toMatchObject({ error: { code: "too_many_streams" } });

			// The server frees the slot once it sees the client go.
			aborts[0].abort();
			let reopened = 0;
			for (let attempt = 0; attempt < 50 && reopened !== 200; attempt += 1) {
				await new Promise((resolve) => setTimeout(resolve, 100));
				const res = await stream(id);
				reopened = res.status;
				if (reopened !== 200) {
					await res.body?.cancel();
				}
			}
			expect(reopened).toBe(200);
		} finally {
			for (const abort of aborts) {
				abort.abort();
			}
			release();
			if (id !== undefined) {
				await settledBackgroundTask(id, reviewer.client);
			}
			await gateway.close();
			gateway = await startGateway(gatewayOptions());
		}
	}, 45_000);

	it("ends an open task stream when its API key is revoked, and refuses the reconnect", async () => {
		const reviewer = await peer({ authorize: "accept-all", maxConcurrentTasks: 2 });
		let release: () => void = () => undefined;
		let started = false;
		reviewer.client.handle("invoice.background.revoked", async () => {
			started = true;
			await new Promise<void>((resolve) => {
				release = resolve;
			});
			return { ok: true };
		});
		await gateway.close();
		gateway = await startGateway({ ...gatewayOptions(), taskSseRevalidateMs: 50 });
		const revocable = createGatewayKey(profile, "sse-revoked");
		let id: string | undefined;
		try {
			const accepted = await api("/v1/tasks", {
				method: "POST",
				key: revocable.key,
				body: JSON.stringify({ peer: reviewer.npub, capability: "invoice.background.revoked", background: true, timeoutSec: 20 }),
			});
			expect(accepted.status).toBe(202);
			id = (await json(accepted)).id as string;
			await waitForPeer(() => started, reviewer.client);
			const open = await api(`/v1/tasks/${id}/events`, { key: revocable.key });
			expect(open.status).toBe(200);
			const live = sseConnection(open);
			await live.readUntil(reviewer.client, (text) => text.includes(": connected"));

			expect(revokeGatewayKey(profile, revocable.id)).toBe(true);
			const ended = await live.readToEnd(reviewer.client);
			expect(ended).not.toContain("event: completed");
			expect((await api(`/v1/tasks/${id}/events`, { key: revocable.key })).status).toBe(401);
		} finally {
			release();
			await gateway.close();
			gateway = await startGateway(gatewayOptions());
		}
	}, 45_000);

	it("closes an open task stream on shutdown", async () => {
		const reviewer = await peer({ authorize: "accept-all", maxConcurrentTasks: 2 });
		let release: () => void = () => undefined;
		let started = false;
		reviewer.client.handle("invoice.background.shutdown", async () => {
			started = true;
			await new Promise<void>((resolve) => {
				release = resolve;
			});
			return { ok: true };
		});
		try {
			const accepted = await api("/v1/tasks", {
				method: "POST",
				body: JSON.stringify({ peer: reviewer.npub, capability: "invoice.background.shutdown", background: true, timeoutSec: 20 }),
			});
			const id = (await json(accepted)).id as string;
			await waitForPeer(() => started, reviewer.client);
			const open = await api(`/v1/tasks/${id}/events`);
			expect(open.status).toBe(200);
			const live = sseConnection(open);
			await live.readUntil(reviewer.client, (text) => text.includes(": connected"));

			const closing = Date.now();
			await gateway.close();
			expect(Date.now() - closing).toBeLessThan(9_000);
			// Shutdown closes the socket: the reader sees the stream end or the
			// connection terminate, never a stream left hanging.
			const outcome = await live.readToEnd(reviewer.client).then(
				() => "ended",
				(error: Error) => error.message,
			);
			expect(["ended", "terminated"]).toContain(outcome);
		} finally {
			release();
			gateway = await startGateway(gatewayOptions());
		}
	}, 45_000);

	it("restores completed and failed background outcomes after restart", async () => {
		const reviewer = await peer({ authorize: "accept-all", maxConcurrentTasks: 4 });
		let completedRuns = 0;
		reviewer.client.handle("invoice.background.saved", () => ({ run: ++completedRuns }));
		const completedResponse = await api("/v1/tasks", {
			method: "POST",
			body: JSON.stringify({ peer: reviewer.npub, capability: "invoice.background.saved", background: true, timeoutSec: 20 }),
		});
		expect(completedResponse.status).toBe(202);
		const completedId = (await json(completedResponse)).id as string;
		const completed = await settledBackgroundTask(completedId, reviewer.client);
		expect(completed).toMatchObject({ status: "completed", result: { output: { run: 1 } } });
		await gateway.close();
		gateway = await startGateway(gatewayOptions());
		expect(await backgroundTask(completedId)).toEqual(completed);
		expect(completedRuns).toBe(1);

		reviewer.client.handle("invoice.background.failed", () => {
			throw new Error("private failure detail");
		});
		const failedResponse = await api("/v1/tasks", {
			method: "POST",
			body: JSON.stringify({ peer: reviewer.npub, capability: "invoice.background.failed", background: true, timeoutSec: 20 }),
		});
		expect(failedResponse.status).toBe(202);
		const failedId = (await json(failedResponse)).id as string;
		const failed = await settledBackgroundTask(failedId, reviewer.client);
		expect(failed).toMatchObject({ status: "failed", error: { code: "task_failed" } });
		expect(JSON.stringify(failed)).not.toContain("private failure detail");
		await gateway.close();
		gateway = await startGateway(gatewayOptions());
		expect(await backgroundTask(failedId)).toEqual(failed);
	}, 45_000);

	it("recovers interrupted background work without rerunning it", async () => {
		const reviewer = await peer({ authorize: "accept-all", maxConcurrentTasks: 2 });
		let runs = 0;
		let release: () => void = () => undefined;
		reviewer.client.handle("invoice.background.unknown", async () => {
			runs += 1;
			await new Promise<void>((resolve) => {
				release = resolve;
			});
			return { run: runs };
		});
		const acceptedResponse = await api("/v1/tasks", {
			method: "POST",
			body: JSON.stringify({ peer: reviewer.npub, capability: "invoice.background.unknown", background: true, timeoutSec: 20 }),
		});
		expect(acceptedResponse.status).toBe(202);
		const id = (await json(acceptedResponse)).id as string;
		await waitForPeer(() => runs === 1, reviewer.client);
		await gateway.close();
		gateway = await startGateway(gatewayOptions());
		expect(await backgroundTask(id)).toMatchObject({ id, status: "running" });
		release();
		const completed = await settledBackgroundTask(id, reviewer.client);
		expect(completed).toMatchObject({
			id,
			status: "completed",
			result: { status: "completed", output: { run: 1 } },
		});
		expect(runs).toBe(1);
	}, 45_000);

	it("ends a recovered task's event stream when the task settles, not at the next recheck", async () => {
		const reviewer = await peer({ authorize: "accept-all", maxConcurrentTasks: 2 });
		let runs = 0;
		let release: () => void = () => undefined;
		reviewer.client.handle("invoice.background.recovered.stream", async () => {
			runs += 1;
			await new Promise<void>((resolve) => {
				release = resolve;
			});
			return { run: runs };
		});
		const acceptedResponse = await api("/v1/tasks", {
			method: "POST",
			body: JSON.stringify({ peer: reviewer.npub, capability: "invoice.background.recovered.stream", background: true, timeoutSec: 30 }),
		});
		expect(acceptedResponse.status).toBe(202);
		const id = (await json(acceptedResponse)).id as string;
		await waitForPeer(() => runs === 1, reviewer.client);
		await gateway.close();
		// So long that only the settle itself can end the stream within this test.
		gateway = await startGateway({ ...gatewayOptions(), taskSseRevalidateMs: 600_000 });
		try {
			const live = sseConnection(await api(`/v1/tasks/${id}/events`));
			await live.readUntil(reviewer.client, (text) => text.includes(": heartbeat"));
			release();
			const end = await live.readToEnd(reviewer.client);
			expect(end).toContain("event: completed");
			expect(end).toContain('"run":1');
		} finally {
			await gateway.close();
			gateway = await startGateway(gatewayOptions());
		}
	}, 45_000);

	it("registers no event stream when a finished background task is submitted again", async () => {
		const reviewer = await peer({ authorize: "accept-all" });
		reviewer.client.handle("invoice.background.replayed", () => ({ ok: true }));
		const submit = () => api("/v1/tasks", {
			method: "POST",
			headers: { "idempotency-key": "replay-finished-background" },
			body: JSON.stringify({ peer: reviewer.npub, capability: "invoice.background.replayed", background: true, timeoutSec: 30 }),
		});
		const id = (await json(await submit())).id as string;
		await settledBackgroundTask(id, reviewer.client);
		await gateway.close();
		gateway = await startGateway(gatewayOptions());
		// A stream registered here would never be marked finished, and would count
		// as a running one when streams are evicted.
		const ensure = vi.spyOn(TaskEventStreams.prototype, "ensure");
		try {
			const replay = await submit();
			expect(replay.status).toBe(202);
			expect(await json(replay)).toMatchObject({ id, status: "completed" });
			expect(ensure).not.toHaveBeenCalled();
		} finally {
			ensure.mockRestore();
		}
	}, 45_000);

	it("starts with stored waiting work above lowered in-flight limits and keeps all of it", async () => {
		await gateway.close();
		const path = gatewayTaskOperationsPath(profile);
		const original = existsSync(path) ? readFileSync(path) : undefined;
		try {
			const seeded = new TaskOperationStore(profile);
			const ids: string[] = [];
			for (let index = 0; index < 3; index++) {
				const view = seeded.submit(key, null, { index }, async (operationId: string) => {
					const base = {
						key: operationId,
						taskId: `stored-task-${index}`,
						peer: "c".repeat(64),
						capability: "invoice.stored",
						deadlineAt: Date.now() + 60_000,
					};
					seeded.save({ ...base, phase: "publishing" });
					seeded.save({ ...base, phase: "waiting" });
					return new Promise<Record<string, unknown>>(() => undefined);
				});
				ids.push(view.id as string);
			}
			seeded.close();

			gateway = await startGateway({ ...gatewayOptions(), maxTaskOperationsInFlight: 1, maxBackgroundTasksInFlight: 1 });
			for (const id of ids) {
				expect(await backgroundTask(id)).toMatchObject({ id, status: "running" });
			}
			await gateway.close();
		} finally {
			if (original) {
				writeFileSync(path, original);
			} else {
				rmSync(path, { force: true });
			}
			gateway = await startGateway(gatewayOptions());
		}
	}, 45_000);

	it("stops within its shutdown budget while a task request is still publishing", async () => {
		const original = NostrTransport.prototype.publishMessage;
		let release: () => void = () => undefined;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		let publishes = 0;
		const spy = vi.spyOn(NostrTransport.prototype, "publishMessage").mockImplementation(async function (
			this: NostrTransport,
			...args: Parameters<NostrTransport["publishMessage"]>
		) {
			// Only the task request is held: a receipt or a message must not start the count.
			if (args[1].contentType !== TASK_CONTENT_TYPE) {
				return original.apply(this, args);
			}
			publishes += 1;
			await held;
			return original.apply(this, args);
		});
		let closing: Promise<void> | undefined;
		let limit: ReturnType<typeof setTimeout> | undefined;
		try {
			const call = api("/v1/tasks", {
				method: "POST",
				headers: { "idempotency-key": "shutdown-budget" },
				body: JSON.stringify({ peer: toNpub(generateKeypair().publicKey), capability: "invoice.slow-relay", timeoutSec: 20 }),
			});
			call.catch(() => undefined);
			await waitFor(() => publishes > 0);
			const started = Date.now();
			closing = gateway.close();
			// The gateway's promise: stopped under the 10 s a container runtime gives.
			const outcome = await Promise.race([
				closing.then(() => "stopped"),
				new Promise((resolve) => {
					limit = setTimeout(() => resolve("still stopping"), 10_000);
				}),
			]);
			expect(outcome).toBe("stopped");
			expect(Date.now() - started).toBeLessThan(10_000);
		} finally {
			clearTimeout(limit);
			release();
			spy.mockRestore();
			await closing;
			gateway = await startGateway(gatewayOptions());
		}
	}, 45_000);
});

describe("agx gateway: subscriptions", () => {
	it("creates, shows, lists and deletes a subscription; the secret is shown once", async () => {
		const hook = await webhook();
		const created = await subscribe({
			url: hook.url,
			events: ["message"],
			allowedPeers: [toNpub(generateKeypair().publicKey)],
		});
		expect(created.secret).toBeTruthy();
		const shown = await json(await api(`/v1/subscriptions/${created.id}`));
		expect(shown).toMatchObject({ id: created.id, url: hook.url, events: ["message"] });
		expect(shown.secret).toBeUndefined();
		const list = await json(await api("/v1/subscriptions"));
		expect(JSON.stringify(list)).toContain(created.id);
		expect(JSON.stringify(list)).not.toContain(created.secret);
		expect((await api(`/v1/subscriptions/${created.id}`, { method: "DELETE" })).status).toBe(204);
		expect((await api(`/v1/subscriptions/${created.id}`)).status).toBe(404);
	});

	it("refuses a subscription nobody could reach, or a capability it could never serve", async () => {
		const hook = await webhook();
		for (const body of [
			{ url: hook.url, events: ["task"], capabilities: ["invoice.review"] },
			{ url: hook.url, events: ["task"], capabilities: ["invoice.*"], acceptAll: true },
			{ url: "ftp://example.com/x", events: ["message"], acceptAll: true },
			{ url: hook.url, events: ["task"], acceptAll: true },
			// Cloud metadata, link-local, multicast: never a webhook.
			{ url: "http://169.254.169.254/latest/meta-data/", events: ["message"], acceptAll: true },
			{ url: "http://[fe80::1]/hook", events: ["message"], acceptAll: true },
			{ url: "http://224.0.0.1/hook", events: ["message"], acceptAll: true },
		]) {
			const res = await api("/v1/subscriptions", { method: "POST", body: JSON.stringify(body) });
			expect(res.status).toBe(400);
			expect((await json(res)).error).toMatchObject({ code: "invalid_subscription" });
		}
	});
});

describe("agx gateway: Agent Card", () => {
	it("keeps a capability on the card when its subscription is replaced", async () => {
		const reader = await peer();
		const card = async () => {
			const res = await api(`/v1/agents/${gateway.npub}?capability=invoice.card&verifyNip05=false`);
			return (await json(res)).supportsCapability;
		};
		const hook = await webhook();
		const body = { url: hook.url, events: ["task"], capabilities: ["invoice.card"], allowedPeers: [reader.npub], advertise: true };
		const first = await subscribe(body);
		await new Promise((r) => setTimeout(r, 2500));
		expect(await card()).toBe(true);
		// What n8n does on a republish: DELETE, then POST the same at once.
		expect((await api(`/v1/subscriptions/${first.id}`, { method: "DELETE" })).status).toBe(204);
		const second = await subscribe(body);
		await new Promise((r) => setTimeout(r, 2500));
		expect(await card()).toBe(true);
		await api(`/v1/subscriptions/${second.id}`, { method: "DELETE" });
	}, 30_000);
	it("replaces a card the profile published before with what its webhooks serve", async () => {
		await gateway.close();
		// What `agx serve --advertise` left on the relays.
		const before = await NostrTransport.create({
			signer: loadIdentity(profile).signer,
			relays: [`ws://127.0.0.1:${relay.port}`],
			ws: WebSocket,
		});
		await before.advertise(["old.capability"], { payloadTypes: [DEFAULT_CONTENT_TYPE] });
		await new Promise((r) => setTimeout(r, 1100));
		gateway = await startGateway(gatewayOptions());
		const res = await api(`/v1/agents/${gateway.npub}?capability=old.capability&verifyNip05=false`);
		expect(await json(res)).toMatchObject({ found: true, capabilities: [], supportsCapability: false });
	}, 30_000);
});

describe("agx gateway: inbound", () => {
	it("runs an allowed agent's task through the webhook and sends its answer back, signed", async () => {
		const requester = await peer();
		let seenOnDisk = "";
		const hook = await webhook((event) => {
			seenOnDisk = readFileSync(seenPath(profile), "utf8");
			return { status: 200, body: { reviewed: (event.payload as { id: number }).id } };
		});
		const sub = await subscribe({
			url: hook.url,
			events: ["task"],
			capabilities: ["invoice.check"],
			allowedPeers: [requester.npub],
		});
		const result = requester.client.request(gateway.npub, "invoice.check", { id: 7 }, { timeoutMs: 20_000 });
		await expect(pumping(result, requester.client)).resolves.toEqual({ reviewed: 7 });
		expect(hook.received).toHaveLength(1);
		const [delivery] = hook.received;
		expect(verify(delivery, sub.secret)).toBe(true);
		expect(delivery.json).toMatchObject({
			event: "task",
			capability: "invoice.check",
			payload: { id: 7 },
			from: requester.npub,
			fromPubkey: requester.publicKey,
		});
		expect(delivery.headers["x-agx-subscription"]).toBe(sub.id);
		// On disk before the webhook had it: a crash while the workflow runs
		// cannot run it again.
		expect(seenOnDisk).toContain(String(delivery.headers["x-agx-delivery"]));
	}, 30_000);

	it("never reaches the webhook for an agent the subscription does not allow, and sends no reply", async () => {
		const receipts: unknown[] = [];
		const stranger = await peer({ onReceipt: (receipt) => void receipts.push(receipt) });
		const hook = await webhook(() => ({ status: 200, body: { ran: true } }));
		await subscribe({
			url: hook.url,
			events: ["task"],
			capabilities: ["invoice.deny"],
			allowedPeers: [toNpub(generateKeypair().publicKey)],
		});
		const result = stranger.client.request(gateway.npub, "invoice.deny", {}, { timeoutMs: 3_000 });
		await expect(pumping(result, stranger.client)).rejects.toThrow(/timed out/);
		expect(hook.received).toHaveLength(0);
		// Not even a delivery receipt: that would confirm the capability to a stranger.
		expect(receipts).toHaveLength(0);
	}, 15_000);

	it("reports a failed workflow as `handler failed`, keeping its details on this side", async () => {
		const requester = await peer();
		const hook = await webhook(() => ({ status: 500, body: { message: "Error in workflow: db.internal:5432 refused" } }));
		await subscribe({ url: hook.url, events: ["task"], capabilities: ["invoice.fail"], allowedPeers: [requester.npub] });
		const result = requester.client.request(gateway.npub, "invoice.fail", {}, { timeoutMs: 20_000 });
		await expect(pumping(result, requester.client)).rejects.toThrow("handler failed");
	}, 30_000);

	it("tries the newest webhook first, and an older one when the newest cannot be reached", async () => {
		const requester = await peer();
		const older = await webhook(() => ({ status: 200, body: { from: "older" } }));
		await subscribe({ url: older.url, events: ["task"], capabilities: ["invoice.route"], allowedPeers: [requester.npub] });
		await new Promise((r) => setTimeout(r, 1100));
		await subscribe({
			url: "http://127.0.0.1:9/gone",
			events: ["task"],
			capabilities: ["invoice.route"],
			allowedPeers: [requester.npub],
		});
		const result = requester.client.request(gateway.npub, "invoice.route", {}, { timeoutMs: 20_000 });
		await expect(pumping(result, requester.client)).resolves.toEqual({ from: "older" });
	}, 30_000);

	it("keeps answering other webhooks' tasks while one workflow is slow", async () => {
		const requester = await peer();
		const slow = await heldWebhook();
		await subscribe({ url: slow.url, events: ["task"], capabilities: ["invoice.slow"], allowedPeers: [requester.npub] });
		const fast = await webhook(() => ({ status: 200, body: { fast: true } }));
		await subscribe({ url: fast.url, events: ["task"], capabilities: ["invoice.fast"], allowedPeers: [requester.npub] });

		const slowResult = requester.client.request(gateway.npub, "invoice.slow", {}, { timeoutMs: 25_000 });
		await waitFor(() => slow.held.length === 1);
		const fastResult = requester.client.request(gateway.npub, "invoice.fast", {}, { timeoutMs: 10_000 });
		await expect(pumping(fastResult, requester.client)).resolves.toEqual({ fast: true });

		slow.answer(0, { slow: true });
		await expect(pumping(slowResult, requester.client)).resolves.toEqual({ slow: true });
	}, 30_000);

	it("tells the requester when a task waited for its webhook past the task's age limit", async () => {
		const requester = await peer();
		const busy = await heldWebhook();
		await subscribe({
			url: busy.url,
			events: ["task"],
			capabilities: ["invoice.queue"],
			allowedPeers: [requester.npub],
			maxTaskAgeSec: 2,
		});
		const first = requester.client.request(gateway.npub, "invoice.queue", { n: 1 }, { timeoutMs: SHARED_MACHINE_MS });
		await waitFor(() => busy.held.length === 1, SHARED_MACHINE_MS);
		// One task per webhook in these tests: the second waits its turn.
		const second = requester.client.request(gateway.npub, "invoice.queue", { n: 2 }, { timeoutMs: SHARED_MACHINE_MS });
		second.catch(() => undefined);
		await new Promise((r) => setTimeout(r, 3500));
		busy.answer(0, { n: 1 });
		await expect(pumping(first, requester.client)).resolves.toEqual({ n: 1 });
		await expect(pumping(second, requester.client)).rejects.toThrow("the workflow was busy for too long");
		expect(busy.held).toHaveLength(1);
	}, 120_000);

	it("refuses tasks past a webhook's queue or the gateway's limit as busy, and keeps reading the inbox", async () => {
		// One running and one waiting per webhook, three tasks in all.
		await gateway.close();
		gateway = await startGateway({ ...gatewayOptions(), maxTasksWaitingPerWebhook: 1, maxTasksInFlight: 3 });
		try {
			const requester = await peer();
			const slow = await heldWebhook();
			await subscribe({ url: slow.url, events: ["task"], capabilities: ["invoice.pile"], allowedPeers: [requester.npub] });
			const other = await heldWebhook();
			await subscribe({ url: other.url, events: ["task"], capabilities: ["invoice.other"], allowedPeers: [requester.npub] });
			const fast = await webhook(() => ({ status: 200, body: { fast: true } }));
			await subscribe({ url: fast.url, events: ["task"], capabilities: ["invoice.quick"], allowedPeers: [requester.npub] });
			const ask = (capability: string, n: number) => {
				const result = requester.client.request(gateway.npub, capability, { n }, { timeoutMs: SHARED_MACHINE_MS });
				result.catch(() => undefined);
				return result;
			};

			const running = ask("invoice.pile", 1);
			await waitFor(() => slow.held.length === 1, SHARED_MACHINE_MS);
			const waiting = ask("invoice.pile", 2);
			await new Promise((r) => setTimeout(r, 1000));
			// The slow webhook's queue is full: refused at once, not held.
			await expect(pumping(ask("invoice.pile", 3), requester.client)).rejects.toThrow("the workflow is busy");
			// The inbox is still read: another webhook's task runs.
			await expect(pumping(ask("invoice.quick", 4), requester.client)).resolves.toEqual({ fast: true });

			const otherRunning = ask("invoice.other", 5);
			await waitFor(() => other.held.length === 1, SHARED_MACHINE_MS);
			// Three tasks in flight: the gateway refuses the next, wherever it goes.
			await expect(pumping(ask("invoice.quick", 6), requester.client)).rejects.toThrow("the gateway is busy");

			slow.answer(0, { n: 1 });
			await expect(pumping(running, requester.client)).resolves.toEqual({ n: 1 });
			await waitFor(() => slow.held.length === 2, SHARED_MACHINE_MS);
			slow.answer(1, { n: 2 });
			await expect(pumping(waiting, requester.client)).resolves.toEqual({ n: 2 });
			other.answer(0, { n: 5 });
			await expect(pumping(otherRunning, requester.client)).resolves.toEqual({ n: 5 });
			expect(slow.held).toHaveLength(2);
			expect(fast.received).toHaveLength(1);
		} finally {
			await gateway.close();
			gateway = await startGateway(gatewayOptions());
		}
	}, 120_000);

	it("answers `result too large` for a workflow answer it could never send on", async () => {
		const requester = await peer();
		const hook = await webhook(() => ({ status: 200, body: "x".repeat(1_100_000) }));
		await subscribe({ url: hook.url, events: ["task"], capabilities: ["invoice.huge"], allowedPeers: [requester.npub] });
		const result = requester.client.request(gateway.npub, "invoice.huge", {}, { timeoutMs: 20_000 });
		await expect(pumping(result, requester.client)).rejects.toThrow("result too large");
	}, 30_000);

	it("tells a task still waiting for its webhook that the gateway is stopping", async () => {
		const requester = await peer();
		const busy = await heldWebhook();
		await subscribe({ url: busy.url, events: ["task"], capabilities: ["invoice.stop"], allowedPeers: [requester.npub] });
		// The first task's workflow never finishes; the second waits for it.
		const first = requester.client.request(gateway.npub, "invoice.stop", { n: 1 }, { timeoutMs: 3_000 });
		first.catch(() => undefined);
		await waitFor(() => busy.held.length === 1);
		// One task per webhook in these tests: the second waits its turn.
		const second = requester.client.request(gateway.npub, "invoice.stop", { n: 2 }, { timeoutMs: 25_000 });
		second.catch(() => undefined);
		await new Promise((r) => setTimeout(r, 1500));
		const closing = gateway.close();
		await expect(pumping(second, requester.client)).rejects.toThrow("the gateway is stopping");
		await closing;
		expect(busy.held).toHaveLength(1);
		busy.answer(0, {});
		gateway = await startGateway(gatewayOptions());
	}, 40_000);

	it("delivers an allowed agent's message in the background, with the depth a reply declares", async () => {
		const sender = await peer();
		const hook = await webhook();
		const sub = await subscribe({ url: hook.url, events: ["message"], allowedPeers: [sender.npub] });
		const sent = await sender.transport.publishMessage(gateway.npub, {
			text: "hello gateway",
			contextId: "thread-9",
			contentType: DEFAULT_CONTENT_TYPE,
			autoDepth: 2,
		});
		expect(sent.ok).toBe(true);
		const delivery = await waitFor(() => hook.received.find((r) => r.json.text === "hello gateway"));
		expect(verify(delivery, sub.secret)).toBe(true);
		expect(delivery.json).toMatchObject({
			event: "message",
			from: sender.npub,
			allowed: true,
			contextId: "thread-9",
			autoDepth: 2,
			replyAutoDepth: 3,
		});
	}, 30_000);

	it("keeps its subscriptions across a restart, and does not run a task again", async () => {
		const requester = await peer();
		let runs = 0;
		const hook = await webhook(() => {
			runs += 1;
			return { status: 200, body: { run: runs } };
		});
		await subscribe({ url: hook.url, events: ["task"], capabilities: ["invoice.restart"], allowedPeers: [requester.npub] });
		const first = requester.client.request(gateway.npub, "invoice.restart", {}, { timeoutMs: 20_000 });
		await expect(pumping(first, requester.client)).resolves.toEqual({ run: 1 });

		await gateway.close();
		gateway = await startGateway(gatewayOptions());
		// The same inbox, read again from the saved cursor: the first task is
		// in the poll window but already handled.
		await new Promise((r) => setTimeout(r, 1500));
		expect(runs).toBe(1);
		const second = requester.client.request(gateway.npub, "invoice.restart", {}, { timeoutMs: 20_000 });
		await expect(pumping(second, requester.client)).resolves.toEqual({ run: 2 });
	}, 45_000);
});
