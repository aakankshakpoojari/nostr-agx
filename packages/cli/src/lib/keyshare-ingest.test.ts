import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { encodeRoomKey, generateRoomKey } from "@nostr-agx/buzz";
import { getProfile, updateProfile } from "./config.js";
import { createIdentity, saveIdentity } from "./identity.js";
import { ingestKeyShare } from "./keyshare-ingest.js";
import { profileDir } from "./paths.js";
import { RoomStore } from "./store/room-store.js";
import { KeyShareSeenStore } from "./store/keyshare-seen-store.js";
import { sandbox } from "../test/helpers.js";

// The receiving side's policy: a room's key is the room ADMIN's to give, an
// already-armed key is never replaced without that authority, and a rotation
// cannot be undone by a replayed older share.

const ADMIN = "aa".repeat(32);
const MEMBER = "bb".repeat(32);
const ROOM = "11111111-1111-1111-1111-111111111111";
const KEY0 = encodeRoomKey(generateRoomKey());
const KEY1 = encodeRoomKey(generateRoomKey());

let box: ReturnType<typeof sandbox>;
let seen: KeyShareSeenStore;

beforeEach(() => {
	box = sandbox();
	const identity = createIdentity();
	saveIdentity("default", identity);
	updateProfile("default", { allow: [ADMIN, MEMBER] });
	seen = new KeyShareSeenStore(box.home);
});

afterEach(() => box.restore());

function ingest(overrides: Partial<Parameters<typeof ingestKeyShare>[0]> = {}) {
	return ingestKeyShare(
		{ from: ADMIN, room: ROOM, key: KEY0, wrapId: "w1", ...overrides },
		{ profileName: "default", allowlist: [ADMIN, MEMBER], seen },
	);
}

describe("ingestKeyShare — room authority", () => {
	it("a room with neither record nor admin accepts its first share and records the sender as its admin", () => {
		expect(ingest().accepted).toBe("imported");
		expect(getProfile("default").roomKeyAdmin[ROOM]).toBe(ADMIN);
	});

	it("an already-armed key is replaced only by the recorded admin — an ordinary allowed peer is refused", () => {
		expect(ingest().accepted).toBe("imported");
		const outcome = ingest({ from: MEMBER, key: KEY1, wrapId: "w2" });
		expect(outcome.accepted).toBe("refused");
		expect(outcome.reason).toContain("not this room's recorded key admin");
		// Nothing moved: the armed key and the admin are unchanged.
		expect(getProfile("default").roomKeys[ROOM]).toBe(KEY0);
		expect(getProfile("default").roomKeyAdmin[ROOM]).toBe(ADMIN);
	});

	it("the room record's requester is the authority when no share has recorded an admin yet", () => {
		// The local mapping: the peer that created the room — here the ADMIN.
		const store = new RoomStore(profileDir("default"));
		store.upsert({
			channelId: ROOM,
			name: "task:share:room",
			taskId: "share",
			topic: null,
			requester: ADMIN,
			participants: [],
			taskState: null,
			relay: "ws://127.0.0.1:7447",
		});
		store.flush();
		expect(ingest({ from: MEMBER, wrapId: "w3" }).accepted).toBe("refused");
		expect(ingest().accepted).toBe("imported");
	});

	it("a share from a peer off the profile's allowlist is refused even for an unrecorded room", () => {
		expect(ingest({ from: "cc".repeat(32), wrapId: "w4" }).reason).toContain("not on this profile's allowlist");
		expect(getProfile("default").roomKeys[ROOM]).toBeUndefined();
	});
});

describe("ingestKeyShare — rotation order", () => {
	beforeEach(() => {
		// Armed under KEY0 by the admin.
		updateProfile("default", { roomKeys: { [ROOM]: KEY0 } });
	});

	it("a rotation replaces the key and RETIRES the outgoing one for decryption", () => {
		const outcome = ingest({ key: KEY1, wrapId: "w5" });
		expect(outcome.accepted).toBe("imported");
		const profile = getProfile("default");
		expect(profile.roomKeys[ROOM]).toBe(KEY1);
		expect(profile.roomKeysRetired[ROOM]).toContain(KEY0);
	});

	it("a re-delivered retired key is dropped, whichever order the replay picks", () => {
		updateProfile("default", { roomKeys: { [ROOM]: KEY1 }, roomKeysRetired: { [ROOM]: [KEY0] } });
		const outcome = ingest({ key: KEY0, wrapId: "w6" });
		expect(outcome.accepted).toBe("refused");
		expect(outcome.reason).toContain("retired");
		expect(getProfile("default").roomKeys[ROOM]).toBe(KEY1);
	});

	it("a share minted before the newest accepted one is stale — a restart cannot undo a rotation", () => {
		// The room was rotated to KEY1, minted at t=200 (recorded at import).
		expect(ingest({ key: KEY1, wrapId: "w7", at: 200 }).accepted).toBe("imported");
		// The serve restarts; the replay re-covers the PRE-rotation share
		// (minted at t=100, never seen by this profile) in either order.
		const stale = ingest({ key: KEY0, wrapId: "w8", at: 100 });
		expect(stale.accepted).toBe("refused");
		expect(stale.reason).toContain("stale");
		expect(getProfile("default").roomKeys[ROOM]).toBe(KEY1);
		// The wrap is decided, so the same stale share never re-decides.
		expect(ingest({ key: KEY0, wrapId: "w8", at: 100 }).accepted).toBe("already-armed");
	});

	it("a NEWER share replaces an armed key even out of page order", () => {
		updateProfile("default", { roomKeysSharedAt: { [ROOM]: 100 } });
		expect(ingest({ key: KEY1, wrapId: "w9", at: 300 }).accepted).toBe("imported");
		expect(getProfile("default").roomKeysSharedAt[ROOM]).toBe(300);
	});

	it("a re-share of the same key is already-armed and still advances the ordering record", () => {
		// beforeEach armed KEY0 with no admin recorded — the same key arriving
		// again (from the member who holds it, or the admin re-sharing) changes
		// nothing, and a share minted BEFORE the accepted one stays stale.
		expect(ingest({ wrapId: "w10", at: 150 }).accepted).toBe("already-armed");
		expect(getProfile("default").roomKeysSharedAt[ROOM]).toBe(150);
		expect(ingest({ wrapId: "w11", at: 100 }).accepted).toBe("refused");
	});
});
