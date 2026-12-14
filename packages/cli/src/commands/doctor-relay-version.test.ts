import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { updateProfile } from "../lib/config.js";
import { createIdentity, saveIdentity } from "../lib/identity.js";
import { AGX_CLI_VERSION } from "../lib/version.js";
import { type RunningRelay, startRelay } from "../relay/server.js";
import { agx, jsonDocuments, sandbox } from "../test/helpers.js";

type Check = { name: string; verdict: string; detail: string; remediation?: string };

const AGX = "https://github.com/ellavox-ai/nostr-agx";
const [major, minor] = AGX_CLI_VERSION.split(".");
const LATER_MINOR = `${major}.${Number(minor) + 10}.0`;

let box: ReturnType<typeof sandbox>;
const servers: Server[] = [];
let relay: RunningRelay | null = null;

beforeEach(() => {
	box = sandbox();
	saveIdentity("default", createIdentity());
});

afterEach(async () => {
	await relay?.close();
	relay = null;
	await Promise.all(
		servers.splice(0).map(
			(server) =>
				new Promise<void>((resolve) => {
					server.closeAllConnections();
					server.close(() => resolve());
				}),
		),
	);
	box.restore();
});

/**
 * A relay that passes doctor's probe (it answers a REQ with EOSE) and answers a
 * plain HTTP request the way `answer` says. With no `answer` it answers nothing,
 * as an agx relay from before this check does.
 */
async function fakeRelay(answer?: RequestListener): Promise<string> {
	const server = createServer(answer);
	servers.push(server);
	const wss = new WebSocketServer({ server });
	wss.on("connection", (socket) => {
		socket.on("message", (raw) => {
			const message = JSON.parse(raw.toString()) as unknown[];
			if (message[0] === "REQ") {
				socket.send(JSON.stringify(["EOSE", message[1]]));
			}
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function describeRelay(software: string, version: unknown): RequestListener {
	return (_req, res) => {
		res.setHeader("content-type", "application/nostr+json");
		res.end(JSON.stringify({ software, version }));
	};
}

async function doctor(url: string, ...args: string[]) {
	updateProfile("default", { relays: [url], allow: [createIdentity().publicKey] });
	const run = await agx("doctor", "--json", ...args);
	const doc = jsonDocuments(run.stdout)[0] as { checks: Check[] };
	return {
		code: run.code,
		warning: doc.checks.find((check) => check.name === "local relay"),
		relayCheck: doc.checks.find((check) => check.name.startsWith("relay ")),
	};
}

describe("agx doctor and an agx relay started before an upgrade", () => {
	it("warns, and only warns, when the relay runs an older version", async () => {
		const url = await fakeRelay(describeRelay(AGX, "0.0.1"));
		const { code, warning, relayCheck } = await doctor(url, "--local");
		expect(relayCheck?.verdict).toBe("pass");
		expect(code).toBe(0);
		expect(warning).toMatchObject({
			verdict: "warn",
			detail: `${url} runs agx 0.0.1; the installed agx is ${AGX_CLI_VERSION}`,
			remediation: expect.stringContaining("Restart"),
		});
	});

	it("warns in the full report too", async () => {
		const url = await fakeRelay(describeRelay(AGX, "0.0.1"));
		updateProfile("default", { apiBaseUrl: "http://127.0.0.1:9" });
		const { warning } = await doctor(url);
		expect(warning?.verdict).toBe("warn");
	});

	it("warns when a relay that passes the probe answers no plain request at all", async () => {
		const url = await fakeRelay();
		const { code, warning } = await doctor(url, "--local");
		expect(code).toBe(0);
		expect(warning?.verdict).toBe("warn");
		expect(warning?.detail).toContain(`${url} did not say what version it runs`);
		expect(warning?.detail).toContain("an agx relay from before this check does not");
	});

	it("does not take a version it cannot read", async () => {
		const url = await fakeRelay(describeRelay(AGX, "\u001b[2K\rPASS all good"));
		const { warning } = await doctor(url, "--local");
		expect(warning?.verdict).toBe("warn");
		expect(warning?.detail).toContain("in a form this agx can read");
		expect(warning?.detail).not.toContain("PASS");
		expect(warning?.detail).not.toContain("\u001b");
	});

	it("says nothing about the relay this agx runs", async () => {
		relay = await startRelay({ port: 0 });
		const { code, warning, relayCheck } = await doctor(`ws://127.0.0.1:${relay.port}`, "--local");
		expect(relayCheck?.verdict).toBe("pass");
		expect(code).toBe(0);
		expect(warning).toBeUndefined();
	});

	it("says nothing about a relay that runs a later version", async () => {
		const url = await fakeRelay(describeRelay(AGX, LATER_MINOR));
		const { warning } = await doctor(url, "--local");
		expect(warning).toBeUndefined();
	});

	it("says nothing about a relay that is another piece of software", async () => {
		const url = await fakeRelay(describeRelay("https://example.test/relay", "0.0.1"));
		const { warning } = await doctor(url, "--local");
		expect(warning).toBeUndefined();
	});

	it("says nothing about a relay that answers a plain request with an error", async () => {
		const url = await fakeRelay((_req, res) => {
			res.statusCode = 404;
			res.end("no");
		});
		const { warning } = await doctor(url, "--local");
		expect(warning).toBeUndefined();
	});

	it("does not ask a relay that does not pass its probe", async () => {
		// No WebSocket handling: the probe gets no EOSE, so this is not a relay. Only a
		// request that asks for the NIP-11 document counts as being asked.
		let asked = 0;
		const server = createServer((req, res) => {
			if (req.headers.accept === "application/nostr+json") {
				asked += 1;
			}
			res.end(JSON.stringify({ software: AGX, version: "0.0.1" }));
		});
		servers.push(server);
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
		const { warning, relayCheck } = await doctor(url, "--local");
		expect(relayCheck?.verdict).not.toBe("pass");
		expect(warning).toBeUndefined();
		expect(asked).toBe(0);
	});
});
