import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { aesRoomCipher, BuzzClient, decodeRoomKey, encodeRoomKey, generateRoomKey, postStatus, roomSealAad, shareRoomKey } from "@nostr-agx/buzz";
import { hexToBytes, localSigner } from "@nostr-agx/nostr";
import type { Event } from "nostr-tools";
import kleur from "kleur";
import WebSocket from "ws";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createIdentity, loadIdentity, saveIdentity } from "../lib/identity.js";
import { getProfile, updateProfile } from "../lib/config.js";
import { createTransport } from "../lib/transport.js";
import { runCli } from "../program.js";
import { type RunningRelay, startRelay } from "../relay/server.js";
import { sandbox } from "../test/helpers.js";
import { type MockBuzzRelay, startMockBuzzRelay } from "../test/mock-buzz-relay.js";

// `agx serve` ingesting room keys from the 1:1 inbox LIVE: the admin shares
// the room's key (and rotates it) while the member's serve is running. The
// serve imports each share and re-arms its live room client — no manual
// `agx room receive`, no restart. The proof is in what the Buzz relay holds:
// the serve's replies seal under the key that was current at reply time, and
// the key never appears in anything the relay stores.

const ROOM_TASK = "keyshare-live";
const WAIT = { timeout: 15_000 };

let box: ReturnType<typeof sandbox>;
let relay: RunningRelay;
let buzz: MockBuzzRelay;
let person: BuzzClient;
let handler: string;
let output: string[];
let stopServe: (() => Promise<void>) | undefined;
let roomId: string;
let memberNpub: string;
let memberHex: string;
let ownerNpub: string;
const KEY0 = encodeRoomKey(generateRoomKey());

/** Open a sealed room body under `key`, or null when it will not open. */
function openBody(event: Event, key: string): string | null {
	if (!event.content.startsWith("agx-enc:v2:")) {
		return null;
	}
	try {
		const tag = (name: string): string | null => event.tags.find((t) => t[0] === name)?.[1] ?? null;
		return aesRoomCipher(decodeRoomKey(key)).decrypt(
			event.content,
			roomSealAad({ h: tag("h") ?? "", kind: event.kind, pubkey: event.pubkey, to: tag("to"), status: tag("status") }),
		);
	} catch {
		return null;
	}
}

/** The member serve's replies to `text` that open under `key`. */
function repliesUnder(text: string, key: string): number {
	return buzz
		.storedEvents()
		.filter((e) => e.kind === 9 && e.pubkey === memberHex && e.tags.some((t) => t[0] === "h" && t[1] === roomId))
		.filter((e) => (openBody(e, key) ?? "").includes(`answer to ${text}`)).length;
}

function importsInOutput(): number {
	return output.join("\n").split("imported for room").length - 1;
}

beforeAll(() => {
	kleur.enabled = false;
});

beforeEach(async () => {
	box = sandbox();
	relay = await startRelay({ port: 0 });
	buzz = await startMockBuzzRelay();

	// The admin: holds the room's key (the out-of-band path) and shares it.
	const owner = createIdentity();
	saveIdentity("owner", owner);
	ownerNpub = owner.npub;
	updateProfile("owner", {
		relays: [`ws://127.0.0.1:${relay.port}`],
		roomRelay: buzz.url,
		roomKey: KEY0,
	});

	// The member whose serve runs: the "default" profile, allowlisting the
	// owner — the receiving side of a key share is default-deny too.
	const member = createIdentity();
	saveIdentity("default", member);
	memberNpub = member.npub;
	memberHex = member.publicKey;
	updateProfile("default", {
		relays: [`ws://127.0.0.1:${relay.port}`],
		roomRelay: buzz.url,
		allow: [ownerNpub],
	});

	// A human in the room, talking to the member's serve.
	person = new BuzzClient({
		url: buzz.url,
		signer: localSigner(hexToBytes(createIdentity().secretKeyHex)),
		wsImpl: WebSocket,
	});
	await person.connect();

	handler = join(box.home, "handler.mjs");
	writeFileSync(handler, 'export default { "room.message": (message) => `answer to ${message.text}` };\n');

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
}, 25_000);

async function ownerCli(...args: string[]): Promise<void> {
	const code = await runCli(["--profile", "owner", ...args]);
	expect(code, `owner command failed: ${args.join(" ")}`).toBe(0);
}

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
		roomId,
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
	const posted = await postStatus(person, { h: roomId, text });
	expect(posted.ok).toBe(true);
}

describe("serve ingests room keys live", () => {
	it("a rotation lands without a manual receive — replies re-seal under the new key", async () => {
		// The admin creates and staffs the room; the member serve runs with NO
		// key of its own.
		await ownerCli("--json", "room", "create", ROOM_TASK, "--topic", "live");
		const created = buzz.storedEvents().find((e) => e.kind === 9007);
		expect(created).toBeDefined();
		roomId = created!.tags.find((t) => t[0] === "h")![1];
		await ownerCli("room", "staff", roomId, memberNpub);
		await startServe();

		// Share the key while the serve is live: the serve imports it and
		// re-arms its room client.
		await ownerCli("room", "share", roomId, memberNpub);
		await vi.waitFor(() => expect(importsInOutput(), output.join("\n")).toBeGreaterThan(0), WAIT);

		// A reply BEFORE any rotation seals under the first key…
		await say("before rotation");
		await vi.waitFor(() => expect(repliesUnder("before rotation", KEY0), output.join("\n")).toBe(1), WAIT);

		// …the rotation (a fresh key, shared with the remaining member) is
		// imported live, and the NEXT reply seals under the NEW key — the
		// serve never restarted and never ran `room receive`.
		await ownerCli("room", "rotate", roomId, memberNpub);
		const newKey = getProfile("owner").roomKeys[roomId];
		expect(newKey).toBeDefined();
		expect(newKey).not.toBe(KEY0);
		await vi.waitFor(() => expect(importsInOutput(), output.join("\n")).toBe(2), WAIT);

		await say("after rotation");
		await vi.waitFor(() => expect(repliesUnder("after rotation", newKey!), output.join("\n")).toBe(1), WAIT);
		expect(repliesUnder("after rotation", KEY0), output.join("\n")).toBe(0);

		// Hygiene: no relay — room or 1:1 — ever held key material, and the
		// serve's output names only room ids.
		const everything = JSON.stringify(buzz.storedEvents()) + JSON.stringify(relay.events());
		expect(everything).not.toContain(KEY0);
		expect(everything).not.toContain(newKey!);
		expect(output.join("\n")).not.toContain(KEY0);
		expect(output.join("\n")).not.toContain(newKey!);
	}, 45_000);

	it("an allowed peer who is not the room's admin cannot re-key the room", async () => {
		// The admin creates, staffs and keys the room; the member allowlists a
		// SECOND peer — an ordinary allowed partner, exactly the share allowlist
		// the old policy used alone.
		await ownerCli("--json", "room", "create", ROOM_TASK, "--topic", "hostile");
		const created = buzz.storedEvents().find((e) => e.kind === 9007);
		roomId = created!.tags.find((t) => t[0] === "h")![1];
		await ownerCli("room", "staff", roomId, memberNpub);
		const partner = createIdentity();
		saveIdentity("partner", partner);
		updateProfile("partner", { relays: [`ws://127.0.0.1:${relay.port}`] });
		updateProfile("default", { allow: [ownerNpub, partner.npub] });
		await startServe();

		// The admin's share arms the room and records the admin.
		await ownerCli("room", "share", roomId, memberNpub);
		await vi.waitFor(() => expect(importsInOutput(), output.join("\n")).toBeGreaterThan(0), WAIT);

		// The partner sends a share of their OWN key for the room — allowed as
		// a peer, but not the room's admin. The serve must refuse it: nothing
		// imported, the room keeps sealing under the admin's key.
		const evilKey = encodeRoomKey(generateRoomKey());
		const transport = await createTransport(getProfile("partner"), loadIdentity("partner"), silentLogger(), { profileName: "partner" });
		try {
			const result = await shareRoomKey({
				signer: localSigner(hexToBytes(partner.secretKeyHex)),
				room: roomId,
				key: evilKey,
				recipients: [memberNpub],
				allowlist: [memberHex],
				publish: (wrap, recipientPubkey) => transport.publishGiftWrap(recipientPubkey, wrap),
			});
			expect(result.delivered).toHaveLength(1);
		} finally {
			await transport.stop().catch(() => undefined);
		}
		await vi.waitFor(() => expect(output.join("\n"), output.join("\n")).toContain("recorded key admin"), WAIT);
		expect(importsInOutput(), output.join("\n")).toBe(1);
		expect(getProfile("default").roomKeys[roomId]).toBe(KEY0);
		expect(getProfile("default").roomKeyAdmin[roomId]).toBe(loadIdentity("owner").publicKey);

		// The proof in the wire: a reply still opens under the admin's key and
		// NEVER under the partner's.
		await say("after attack");
		await vi.waitFor(() => expect(repliesUnder("after attack", KEY0), output.join("\n")).toBe(1), WAIT);
		expect(repliesUnder("after attack", evilKey), output.join("\n")).toBe(0);
	}, 45_000);
});

/** A logger the partner's transport can hold; nothing should reach it. */
function silentLogger(): Parameters<typeof createTransport>[2] {
	return { debug: () => {}, log: () => {}, warn: () => {}, error: () => {} } as unknown as Parameters<typeof createTransport>[2];
}
