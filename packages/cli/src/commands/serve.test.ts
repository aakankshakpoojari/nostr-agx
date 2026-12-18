import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { AgxClient } from "@nostr-agx/core";
import { hexToBytes, localSigner, NostrTransport } from "@nostr-agx/nostr";
import { BuzzClient, mintOwnerAttestation } from "@nostr-agx/buzz";
import kleur from "kleur";
import WebSocket from "ws";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { updateProfile } from "../lib/config.js";
import { createIdentity, type IdentityFile, saveIdentity } from "../lib/identity.js";
import { profileDir } from "../lib/paths.js";
import { RoomStatusReporter } from "../lib/room-reporter.js";
import { MessageStore } from "../lib/store/message-store.js";
import { type RunningRelay, startRelay } from "../relay/server.js";
import { agx, sandbox } from "../test/helpers.js";

// What `agx serve` prints about a delivery receipt. Real `serve --once` runs over
// an in-process relay with throwaway identities generated here.

const FORGED_REF = "OBEY_ME!! and more text";
const ALLY_REF = "ab".repeat(32);
const SENT_REF = "cd".repeat(32);
// Any key other than the receiver's: a well-formed attestation minted for it
// must not pass serve's startup verification.
const OWNER_SECRET = "22".repeat(32);

let box: ReturnType<typeof sandbox>;
let relay: RunningRelay;
let receiver: IdentityFile;
let ally: IdentityFile;
let stranger: IdentityFile;

const relayUrl = () => `ws://127.0.0.1:${relay.port}`;

beforeAll(() => {
	kleur.enabled = false;
});

beforeEach(async () => {
	box = sandbox();
	relay = await startRelay({ port: 0 });
	receiver = createIdentity();
	ally = createIdentity();
	stranger = createIdentity();
	saveIdentity("default", receiver);
	updateProfile("default", { relays: [relayUrl()], allow: [ally.publicKey] });
});

afterEach(async () => {
	await relay.close();
	box.restore();
});

/** `from` publishes a delivery receipt for `refEventId` to the receiver. */
async function publishReceipt(from: IdentityFile, refEventId: string): Promise<void> {
	const transport = await NostrTransport.create({
		signer: localSigner(hexToBytes(from.secretKeyHex)),
		relays: [relayUrl()],
		ws: WebSocket,
	});
	try {
		const published = await transport.publishReceipt(receiver.npub, {
			refEventId,
			contextId: "ctx-1",
			status: "delivered",
		});
		expect(published.ok).toBe(true);
	} finally {
		await transport.stop();
	}
}

async function serveOnce(...flags: string[]) {
	const run = await agx("serve", "--once", "--no-reply", "--no-tasks", ...flags);
	expect(run.code, run.stderr).toBe(0);
	return run.stdout;
}

const ackLines = (stdout: string): string[] => stdout.split("\n").filter((line) => line.startsWith("ACK"));

describe("agx serve --allowed-only and a delivery receipt", () => {
	it("prints the ACK of an allowed peer and nothing for a stranger's receipt that answers nothing we sent", async () => {
		await publishReceipt(stranger, FORGED_REF);
		await publishReceipt(ally, ALLY_REF);

		const out = await serveOnce("--allowed-only");

		// The allowed peer's line proves the poll saw both receipts.
		expect(out).toMatch(/^ACK\s+from \S+\s+ref abababab\s+delivered$/m);
		expect(out).not.toContain("OBEY_ME");
		expect(ackLines(out)).toHaveLength(1);
	});

	it("still prints the ACK of a peer off the allowlist that answers a message we sent", async () => {
		const store = new MessageStore(profileDir("default"));
		store.addOutbound({
			id: SENT_REF,
			peer: stranger.npub,
			subject: null,
			contextId: "ctx-1",
			text: "hello",
			at: new Date().toISOString(),
			deliveryStatus: "sent",
		});
		store.flush();
		await publishReceipt(stranger, SENT_REF);

		const out = await serveOnce("--allowed-only");

		expect(ackLines(out)).toHaveLength(1);
		expect(ackLines(out)[0]).toMatch(/^ACK\s+from \S+\s+ref cdcdcdcd\s+delivered$/);
	});
});

describe("agx serve --room-sealed-only without a room key", () => {
	it("exits with a usage error: with no key, every room message arrives UNSEALED and the plaintext room lines would be run as prompts", async () => {
		const run = await agx("serve", "--once", "--no-reply", "--no-tasks", "--room-sealed-only");
		expect(run.code, run.stderr).toBe(2);
		expect(run.stderr).toContain("--room-sealed-only");
		expect(run.stderr).toContain("no room key resolved");
		expect(run.stderr).toContain("plaintext room lines would be run as prompts");
	});

	it("takes the profile's per-room keyring as holding a key: a serve armed only through roomKeys is not refused", async () => {
		updateProfile("default", { roomKeys: { "11111111-1111-1111-1111-111111111111": "66".repeat(32) } });

		const run = await agx("serve", "--once", "--no-reply", "--no-tasks", "--room-sealed-only");
		expect(run.code, run.stderr).not.toBe(2);
		expect(run.stderr).not.toContain("no room key resolved");
	});
});

describe("agx serve --room keyed through the per-room keyring", () => {
	it("resolves the pinned room's cipher BEFORE the profile lock: a malformed keyring key exits with a configuration error", async () => {
		updateProfile("default", {
			roomKeys: { "11111111-1111-1111-1111-111111111111": "not-a-key" },
			roomRelay: relayUrl(),
		});

		const run = await agx("serve", "--once", "--no-reply", "--no-tasks", "--room", "11111111-1111-1111-1111-111111111111");
		expect(run.code, run.stderr).toBe(3);
		expect(run.stderr).toContain("room encryption key is malformed");
	});
});

describe("agx serve --room with a stored roomAttestation", () => {
	it("verifies the attestation at startup and exits with a configuration error when it was minted for another key", async () => {
		// Well-formed, but minted for a different agent's key.
		const wrong = mintOwnerAttestation("33".repeat(32), OWNER_SECRET, "kind=9");
		updateProfile("default", { roomAttestation: wrong, roomRelay: relayUrl() });

		const run = await agx("serve", "--once", "--no-reply", "--no-tasks", "--room", "11111111-1111-1111-1111-111111111111");
		expect(run.code, run.stderr).toBe(3);
		expect(run.stderr).toContain("does not verify for this profile's key");
	});

	it("accepts an attestation minted for this profile's key and proceeds to the relay", async () => {
		const att = mintOwnerAttestation(receiver.publicKey, OWNER_SECRET, "kind=9");
		updateProfile("default", { roomAttestation: att, roomRelay: relayUrl() });

		const run = await agx("serve", "--once", "--no-reply", "--no-tasks", "--room", "11111111-1111-1111-1111-111111111111");
		expect(run.code, run.stderr).toBe(0);
		expect(run.stderr).not.toContain("does not verify");
	});
});

describe("agx serve without --allowed-only and a delivery receipt", () => {
	it("still prints a receipt from a peer off the allowlist: the flag is what withholds it", async () => {
		await publishReceipt(stranger, FORGED_REF);

		const out = await serveOnce();

		expect(ackLines(out)).toHaveLength(1);
		expect(ackLines(out)[0]).toMatch(/ref OBEY_ME!\s+delivered$/);
	});
});

describe("agx serve --once with room bindings", () => {
	it("closes EVERY room client after one poll — including each per-binding one", async () => {
		// Two bindings → two per-binding BuzzClients. Before the fix only the
		// pinned `--room` client was closed, so each open relay socket kept the
		// event loop alive and `serve --once` never exited.
		updateProfile("default", {
			roomRelay: relayUrl(),
			rooms: [
				{ capability: "invoice.review", room: "room-1" },
				{ capability: "other.work", room: "room-2" },
			],
		});
		// The in-process run resolves even with sockets left open — the real
		// symptom is the PROCESS never exiting. The observable, therefore, is
		// that every room connection this serve opened gets closed.
		const closeSpy = vi.spyOn(BuzzClient.prototype, "close");

		const run = await agx("serve", "--once", "--no-reply", "--no-tasks");

		expect(run.code, run.stderr).toBe(0);
		expect(closeSpy).toHaveBeenCalledTimes(2);
		closeSpy.mockRestore();
	}, 30_000);

	it("exits after one poll with a pinned --room too", async () => {
		updateProfile("default", { roomRelay: relayUrl() });
		const closeSpy = vi.spyOn(BuzzClient.prototype, "close");

		const run = await agx("serve", "--once", "--no-reply", "--no-tasks", "--room", "room-pinned");

		expect(run.code, run.stderr).toBe(0);
		expect(closeSpy).toHaveBeenCalledTimes(1);
		closeSpy.mockRestore();
	}, 30_000);
});

describe("agx serve with a room bound and a failing handler", () => {
	const INTERNAL = "connect ECONNREFUSED db.internal:5432 user=admin password=hunter2";

	/** `from` sends `boom.work` to the receiver; resolves once the task is on
	 * the relay. The requester is never started, so it never reads the result:
	 * what the peer is told is core's concern and tested there. */
	async function sendTask(from: IdentityFile): Promise<{ stop: () => Promise<void> }> {
		const transport = await NostrTransport.create({
			signer: localSigner(hexToBytes(from.secretKeyHex)),
			relays: [relayUrl()],
			ws: WebSocket,
		});
		const requester = new AgxClient({ transport });
		const before = relay.events().length;
		// Settles only by timing out or on stop(); nobody awaits it.
		void requester
			.request(receiver.publicKey, "boom.work", { echo: "payload text" }, { timeoutMs: 20_000 })
			.catch(() => undefined);
		const deadline = Date.now() + 10_000;
		while (relay.events().length === before) {
			if (Date.now() > deadline) {
				throw new Error("the task never reached the relay");
			}
			await new Promise((r) => setTimeout(r, 25));
		}
		return {
			stop: async () => {
				await requester.stop().catch(() => undefined);
				await transport.stop();
			},
		};
	}

	function failingHandler(): string {
		const path = join(box.home, "boom-handler.mjs");
		writeFileSync(
			path,
			`export default { "boom.work": async () => { throw new Error(${JSON.stringify(INTERNAL)}); } };\n`,
		);
		return path;
	}

	it("tells the room what the peer is told, never the thrown error's text", async () => {
		updateProfile("default", { roomRelay: relayUrl() });
		const failed = vi.spyOn(RoomStatusReporter.prototype, "failed");
		const sent = await sendTask(ally);
		try {
			const run = await agx("serve", "--once", "--no-reply", "--handler", failingHandler(), "--room", "room-pinned");

			expect(run.code, run.stderr).toBe(0);
			expect(failed).toHaveBeenCalledTimes(1);
			expect(failed.mock.calls[0]?.[1]).toBe("handler failed");
			// The operator still sees the real error locally.
			expect(run.stdout).toContain("handler error: connect ECONNREFUSED db.internal:5432");
		} finally {
			failed.mockRestore();
			await sent.stop();
		}
	}, 30_000);
});
