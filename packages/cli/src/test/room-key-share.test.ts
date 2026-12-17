import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { decodeRoomKey, encodeRoomKey, generateRoomKey } from "@nostr-agx/buzz";
import { getProfile } from "../lib/config.js";
import { startRelay, type RunningRelay } from "../relay/server.js";
import { startMockBuzzRelay, type MockBuzzRelay } from "./mock-buzz-relay.js";
import { agx, sandbox, type CliRun } from "./helpers.js";

/**
 * The per-meeting key share: one key per room, delivered to named members
 * over the encrypted 1:1 transport, refused for non-members, imported by the
 * receiving side, rotated and forgotten. Hygiene runs through everything
 * (NOS-1): the key is never printed, never in argv, and never in the
 * activity journal.
 *
 * In-process (`runCli`), against a real local relay for the 1:1 transport and
 * a mock Buzz relay for the room.
 */

let box: ReturnType<typeof sandbox>;
let relay: RunningRelay;
let buzz: MockBuzzRelay;
let ownerNpub: string;
let memberNpub: string;
let strangerNpub: string;
let roomId: string;

async function newProfile(name: string): Promise<string> {
	await agx("--profile", name, "identity", "new");
	await agx("--profile", name, "config", "set", "relays", `ws://127.0.0.1:${relay.port}`);
	await agx("--profile", name, "config", "set", "roomRelay", buzz.url);
	const show = await agx("--profile", name, "identity", "show");
	const npub = /npub1[0-9a-z]+/.exec(show.stdout)?.[0];
	if (!npub) throw new Error(`no npub for ${name}`);
	return npub;
}

beforeAll(async () => {
	box = sandbox();
	relay = await startRelay({ port: 0 });
	buzz = await startMockBuzzRelay();
	ownerNpub = await newProfile("share-owner");
	memberNpub = await newProfile("share-member");
	strangerNpub = await newProfile("share-stranger");
	// The owner's room: staffed with the member, and the member holds a key
	// (the profile's roomKey path arms the share).
	await agx("--profile", "share-owner", "identity", "allow", memberNpub);
	await agx("--profile", "share-owner", "config", "set", "roomKey", KEY);
	const created = await agx("--profile", "share-owner", "--json", "room", "create", "t-keyshare", "--topic", "secret", "--participant", memberNpub);
	expect(created.code, created.stderr).toBe(0);
	roomId = (JSON.parse(created.stdout) as { roomId: string }).roomId;
});

afterAll(async () => {
	await relay?.close();
	await buzz?.close();
	box?.restore();
});

const KEY = encodeRoomKey(generateRoomKey());
const KEY_BYTES = Array.from(decodeRoomKey(KEY));

function expectNoLeak(run: CliRun, secret: string): void {
	expect(`${run.stdout}${run.stderr}`).not.toContain(secret);
}

describe("room share", () => {
	it("delivers the key to a member over the 1:1 transport — the key is in no relay, no output", async () => {
		const run = await agx("--profile", "share-owner", "--json", "room", "share", roomId, memberNpub);
		expect(run.code, run.stderr).toBe(0);
		const doc = JSON.parse(run.stdout) as { delivered: { to: string; wrapId: string }[]; refused: unknown[] };
		expect(doc.delivered).toHaveLength(1);
		expect(doc.refused).toHaveLength(0);
		expectNoLeak(run, KEY);
		// The wrap exists on the 1:1 relay, gift-wrapped — kind 1059 — and its
		// content (three layers of NIP-44) never contains the key.
		const wrap = relay.events().find((e) => e.kind === 1059);
		expect(wrap).toBeDefined();
		expect(wrap?.tags).toContainEqual(["p", expect.stringMatching(/^[0-9a-f]{64}$/)]);
		expect(wrap?.content).not.toContain(KEY);
		expect(wrap?.content).not.toContain(Buffer.from(KEY_BYTES).toString("hex"));
		// Room records stay key-free: the room mapping is the member list.
		const rooms = await agx("--profile", "share-owner", "--json", "room", "list");
		expectNoLeak(rooms, KEY);
	});

	it("refuses a recipient that is not a member of the room", async () => {
		const run = await agx("--profile", "share-owner", "--json", "room", "share", roomId, memberNpub, strangerNpub);
		expect(run.code, run.stderr).toBe(0);
		const doc = JSON.parse(run.stdout) as { delivered: unknown[]; refused: { to: string; reason: string }[] };
		expect(doc.delivered).toHaveLength(1);
		expect(doc.refused).toHaveLength(1);
		expect(doc.refused[0]?.reason).toMatch(/member list/);
		expectNoLeak(run, KEY);
	});

	it("the key is never accepted in argv (--room-key is not an option here)", async () => {
		const run = await agx("--profile", "share-owner", "room", "share", roomId, memberNpub, "--room-key", KEY);
		expect(run.code).not.toBe(0);
		// The refusal quotes nothing that looks like a key.
		expect(run.stderr).not.toContain(KEY);
	});

	it("fails loudly with no key to share", async () => {
		const created = await agx("--profile", "share-stranger", "--json", "room", "create", "t-nokey", "--topic", "x");
		expect(created.code).toBe(0);
		const other = (JSON.parse(created.stdout) as { roomId: string }).roomId;
		const run = await agx("--profile", "share-stranger", "room", "share", other, strangerNpub);
		expect(run.code).not.toBe(0);
	});

	it("is not written to the profile's activity journal", async () => {
		const { readFileSync } = await import("node:fs");
		const { join } = await import("node:path");
		const { profileDir } = await import("../lib/paths.js");
		const journal = join(profileDir("share-owner"), "activity.jsonl");
		if (existsSync(journal)) {
			expect(readFileSync(journal, "utf8")).not.toContain(KEY);
		}
	});
});

describe("room receive", () => {
	it("imports a share from an allowlisted member into the per-room keyring", async () => {		// The member allowlists the owner first: receiving side, default-deny.
		await agx("--profile", "share-member", "identity", "allow", ownerNpub);
		const run = await agx("--profile", "share-member", "--json", "room", "receive");
		expect(run.code, run.stderr).toBe(0);
		const doc = JSON.parse(run.stdout) as { imported: string[]; refused: unknown[] };
		expect(doc.imported).toContain(roomId);
		expectNoLeak(run, KEY);
		const stored = getProfile("share-member").roomKeys[roomId];
		expect(stored).toBe(KEY);
	});

	it("refuses a share from a peer NOT on the receiving profile's allowlist", async () => {
		// A stranger mints their own room and shares "its" key to the member:
		// the wrap opens (the member is the addressee) but the sender is not
		// allowlisted, so the key is dropped and nothing is stored.
		const otherKey = encodeRoomKey(generateRoomKey());
		await agx("--profile", "share-stranger", "config", "set", "roomKey", otherKey);
		const created = await agx("--profile", "share-stranger", "--json", "room", "create", "t-stranger", "--topic", "x", "--participant", memberNpub);
		expect(created.code, created.stderr).toBe(0);
		const other = (JSON.parse(created.stdout) as { roomId: string }).roomId;
		const shared = await agx("--profile", "share-stranger", "--json", "room", "share", other, memberNpub);
		expect(shared.code, shared.stderr).toBe(0);

		const before = JSON.stringify(getProfile("share-member").roomKeys);
		const run = await agx("--profile", "share-member", "--json", "room", "receive");
		expect(run.code, run.stderr).toBe(0);
		const doc = JSON.parse(run.stdout) as { imported: string[]; refused: { from: string; reason: string }[] };
		expect(doc.imported).not.toContain(other);
		expect(doc.refused.length).toBeGreaterThan(0);
		expect(doc.refused[0]?.reason).toMatch(/allowlist/);
		expect(JSON.stringify(getProfile("share-member").roomKeys)).toBe(before);
	});
});

describe("room rotate / forget / keys", () => {
	it("rotation arms a new key, retains the old for decryption, and shares it with remaining members", async () => {
		const rotated = await agx("--profile", "share-owner", "--json", "room", "rotate", roomId, memberNpub);
		expect(rotated.code, rotated.stderr).toBe(0);
		expectNoLeak(rotated, KEY);
		const ownerKeys = getProfile("share-owner");
		expect(ownerKeys.roomKeys[roomId]).toBeDefined();
		expect(ownerKeys.roomKeys[roomId]).not.toBe(KEY);
		expect(ownerKeys.roomKeysRetired[roomId]).toContain(KEY);
		// The member imported the NEW key on their next receive.
		const received = await agx("--profile", "share-member", "--json", "room", "receive");
		expect(received.code, `${received.stdout}\n${received.stderr}`).toBe(0);
		const receivedDoc = JSON.parse(received.stdout) as { imported: string[]; refused: unknown[] };
		expect(getProfile("share-member").roomKeys[roomId], JSON.stringify({ owner: ownerKeys.roomKeys[roomId], imported: receivedDoc.imported, refused: receivedDoc.refused })).toBe(ownerKeys.roomKeys[roomId]);
	});

	it("rotation without named recipients is refused before anything rotates", async () => {
		// The recorded participants cannot stand in for the remaining members:
		// RoomStore only ever adds them, so the member being rotated out is
		// still on the list — defaulting to it would re-share the new key with
		// the one person it must not reach.
		const before = getProfile("share-owner");
		const run = await agx("--profile", "share-owner", "room", "rotate", roomId);
		expect(run.code, run.stderr).toBe(2);
		expect(run.stderr).toContain("Name the members who keep access");
		const after = getProfile("share-owner");
		// Nothing rotated: the same key still arms the room, nothing retired.
		expect(after.roomKeys[roomId]).toBe(before.roomKeys[roomId]);
		expect(after.roomKeysRetired[roomId] ?? []).toEqual(before.roomKeysRetired[roomId] ?? []);
	});

	it("`room keys` lists rooms without any key material", async () => {
		const run = await agx("--profile", "share-owner", "--json", "room", "keys");
		expect(run.code, run.stderr).toBe(0);
		const doc = JSON.parse(run.stdout) as { rooms: { roomId: string; sealed: boolean; retired: number }[] };
		expect(doc.rooms.some((r) => r.roomId === roomId && r.sealed)).toBe(true);
		expect(run.stdout).not.toContain(KEY);
	});

	it("`room forget` drops the room's key and retired keys", async () => {
		const run = await agx("--profile", "share-owner", "--json", "room", "forget", roomId);
		expect(run.code, run.stderr).toBe(0);
		const profile = getProfile("share-owner");
		expect(profile.roomKeys[roomId]).toBeUndefined();
		expect(profile.roomKeysRetired[roomId]).toBeUndefined();
	});
});
