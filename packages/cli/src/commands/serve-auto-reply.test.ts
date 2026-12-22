import { hexToBytes, localSigner, NostrTransport } from "@nostr-agx/nostr";
import kleur from "kleur";
import WebSocket from "ws";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { updateProfile } from "../lib/config.js";
import { createIdentity, type IdentityFile, saveIdentity } from "../lib/identity.js";
import { type RunningRelay, startRelay } from "../relay/server.js";
import { agx, sandbox } from "../test/helpers.js";

// The local bounds `agx serve` puts on its own automated replies. SPEC
// "Automated-reply depth": an implementation MUST bound automated replies per
// conversation AND per peer, because a peer picks the conversation id and can
// pick a fresh one for every message. Real `serve --once` runs over an
// in-process relay with throwaway identities generated here.

let box: ReturnType<typeof sandbox>;
let relay: RunningRelay;
let receiver: IdentityFile;
let ally: IdentityFile;

const relayUrl = () => `ws://127.0.0.1:${relay.port}`;

beforeAll(() => {
	kleur.enabled = false;
});

beforeEach(async () => {
	box = sandbox();
	relay = await startRelay({ port: 0 });
	receiver = createIdentity();
	ally = createIdentity();
	saveIdentity("default", receiver);
	updateProfile("default", { relays: [relayUrl()], allow: [ally.publicKey] });
});

afterEach(async () => {
	await relay.close();
	box.restore();
});

/** The ally sends one plain message per conversation id, in order. */
async function sendFromAlly(contextIds: string[]): Promise<void> {
	const transport = await NostrTransport.create({
		signer: localSigner(hexToBytes(ally.secretKeyHex)),
		relays: [relayUrl()],
		ws: WebSocket,
	});
	try {
		for (const contextId of contextIds) {
			const published = await transport.publishMessage(receiver.npub, { text: "ping", contextId });
			expect(published.ok).toBe(true);
		}
	} finally {
		await transport.stop();
	}
}

const replyLines = (stdout: string): string[] => stdout.split("\n").filter((line) => line.startsWith("REPLY →"));

describe("agx serve: automated replies are bounded per peer", () => {
	it("stops replying to one peer after 60 automated replies in an hour, even when every message opens a new conversation", async () => {
		const contextIds = Array.from({ length: 61 }, (_, i) => `ctx-${i}`);
		await sendFromAlly(contextIds);

		const run = await agx("serve", "--once", "--no-tasks");

		expect(run.code, run.stderr).toBe(0);
		// One conversation each, so a per-conversation bound alone never trips.
		expect(replyLines(run.stdout)).toHaveLength(60);
		expect(run.stdout).toContain("in the last hour (limit 60)");
	}, 180_000);
});

describe("agx serve --max-auto-depth", () => {
	it("sends no automated reply at all with --max-auto-depth 0", async () => {
		await sendFromAlly(["ctx-zero"]);

		const run = await agx("serve", "--once", "--no-tasks", "--max-auto-depth", "0");

		expect(run.code, run.stderr).toBe(0);
		expect(replyLines(run.stdout)).toHaveLength(0);
		expect(run.stdout).toContain("reached its ceiling (0)");
	}, 60_000);

	it("refuses a value that is not a whole number from 0 to 255", async () => {
		for (const value of ["abc", "-1", "256", "1.5"]) {
			const run = await agx("serve", "--once", "--no-tasks", "--max-auto-depth", value);

			expect(run.code, `${value}: ${run.stdout}`).toBe(2);
			expect(run.stderr).toContain("--max-auto-depth");
		}
	}, 60_000);

	it("does not repeat the refused value back", async () => {
		const run = await agx("serve", "--once", "--no-tasks", "--max-auto-depth", "not-a-depth-xyz");

		expect(run.code).toBe(2);
		expect(run.stdout + run.stderr).not.toContain("not-a-depth-xyz");
	}, 60_000);
});
