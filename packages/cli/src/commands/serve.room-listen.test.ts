import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { BuzzClient, postStatus } from "@nostr-agx/buzz";
import { hexToBytes, localSigner } from "@nostr-agx/nostr";
import kleur from "kleur";
import WebSocket from "ws";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { updateProfile } from "../lib/config.js";
import { createIdentity, saveIdentity } from "../lib/identity.js";
import { runCli } from "../program.js";
import { type RunningRelay, startRelay } from "../relay/server.js";
import { sandbox } from "../test/helpers.js";
import { type MockBuzzRelay, startMockBuzzRelay } from "../test/mock-buzz-relay.js";

// `agx serve --room-listen` itself, run in-process against a mock Buzz relay
// and stopped the way Ctrl-C stops it. Throwaway identities generated here.

const ROOM = "room-listen-test";
const WAIT = { timeout: 10_000 };

let box: ReturnType<typeof sandbox>;
let relay: RunningRelay;
let buzz: MockBuzzRelay;
let person: BuzzClient;
let handler: string;
let output: string[];
let stopServe: (() => Promise<void>) | undefined;

beforeAll(() => {
	kleur.enabled = false;
});

beforeEach(async () => {
	box = sandbox();
	relay = await startRelay({ port: 0 });
	buzz = await startMockBuzzRelay();
	saveIdentity("default", createIdentity());
	updateProfile("default", { relays: [`ws://127.0.0.1:${relay.port}`] });
	handler = join(box.home, "handler.mjs");
	writeFileSync(handler, 'export default { "room.message": (message) => `answer to ${message.text}` };\n');
	person = new BuzzClient({
		url: buzz.url,
		signer: localSigner(hexToBytes(createIdentity().secretKeyHex)),
		wsImpl: WebSocket,
	});
	await person.connect();
	output = [];
	const record = (...args: unknown[]) => {
		output.push(args.map(String).join(" "));
	};
	vi.spyOn(console, "log").mockImplementation(record);
	vi.spyOn(console, "error").mockImplementation(record);
});

afterEach(async () => {
	await stopServe?.();
	stopServe = undefined;
	vi.restoreAllMocks();
	person.close();
	await buzz.close();
	await relay.close();
	box.restore();
	// Longer than the shutdown wait in stopServe.
}, 25_000);

/** Start `agx serve --room-listen` and wait until its room subscription is live. */
async function startServe(): Promise<void> {
	const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as unknown as typeof process.exit);
	const before = { SIGINT: process.listeners("SIGINT"), SIGTERM: process.listeners("SIGTERM") };
	const added = (signal: "SIGINT" | "SIGTERM") =>
		process.listeners(signal).filter((listener) => !before[signal].includes(listener));

	const done = runCli([
		"serve",
		"--handler",
		handler,
		"--room",
		ROOM,
		"--room-relay",
		buzz.url,
		"--room-listen",
		"--poll-interval",
		"100",
	]);
	await vi.waitFor(() => {
		expect(buzz.subscriptionCount(), output.join("\n")).toBe(1);
		expect(added("SIGTERM"), output.join("\n")).toHaveLength(1);
	}, WAIT);

	stopServe = async () => {
		added("SIGTERM")[0]?.("SIGTERM");
		await done;
		// Exit code 0 is the end of the shutdown. Its 10s fallback exits with
		// another code while the shutdown is still running.
		await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0), { timeout: 20_000 });
		for (const signal of ["SIGINT", "SIGTERM"] as const) {
			for (const listener of added(signal)) {
				process.removeListener(signal, listener);
			}
		}
	};
}

/** A person types a line in the room. */
async function say(text: string): Promise<void> {
	const posted = await postStatus(person, { h: ROOM, text });
	expect(posted.ok).toBe(true);
}

const repliesTo = (text: string): number =>
	buzz.storedEvents().filter((event) => event.content.endsWith(`answer to ${text}`)).length;

async function answered(text: string): Promise<void> {
	await vi.waitFor(() => expect(repliesTo(text), output.join("\n")).toBeGreaterThan(0), WAIT);
}

describe("agx serve --room-listen", () => {
	it("does not answer what was already in the room when it started", async () => {
		await say("old question");
		await startServe();
		await say("new question");
		// Replies are posted in order, so one for the old message would be here by now.
		await answered("new question");

		expect(repliesTo("old question")).toBe(0);
		expect(repliesTo("new question")).toBe(1);
	}, 30_000);

	it("answers each message once across a reconnect, including one posted while it was away", async () => {
		await startServe();
		await say("first");
		await answered("first");

		buzz.dropSubscribers();
		await say("while away");
		await answered("while away");
		await say("last");
		await answered("last");

		expect(["first", "while away", "last"].map(repliesTo)).toEqual([1, 1, 1]);
	}, 30_000);

	it("says so when the relay ends the room subscription", async () => {
		await startServe();

		// The reason is the relay's own text, so its escape codes must not reach the terminal.
		buzz.endSubscriptions("restricted: channel access revoked\u001b[2J");

		await vi.waitFor(() => {
			expect(output.join("\n")).toContain("restricted: channel access revoked");
		}, WAIT);
		expect(output.join("\n")).not.toContain("\u001b[2J");
	}, 30_000);
});
