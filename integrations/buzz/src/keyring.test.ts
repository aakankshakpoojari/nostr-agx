import { describe, expect, it } from "vitest";
import { roomSealAad } from "./room.js";
import { encodeRoomKey, generateRoomKey } from "./cipher.js";
import { RoomKeyring, roomKeyringEntries, roomKeyringFromEntries, roomOfAad } from "./keyring.js";

/** The AAD the room layer binds: the room's `h` is the first field. */
function aadFor(h: string, pubkey = "a".repeat(64)): string {
	return roomSealAad({ h, kind: 9, pubkey });
}

describe("RoomKeyring picks by room id", () => {
	it("seals each room with its own key, and only that key opens it", () => {
		const keyring = new RoomKeyring();
		keyring.set("room-a", generateRoomKey());
		keyring.set("room-b", generateRoomKey());

		const sealedA = keyring.encrypt("ella is in meeting A", aadFor("room-a"));
		const sealedB = keyring.encrypt("ella is in meeting B", aadFor("room-b"));

		expect(keyring.decrypt(sealedA, aadFor("room-a"))).toBe("ella is in meeting A");
		expect(keyring.decrypt(sealedB, aadFor("room-b"))).toBe("ella is in meeting B");
		// The other room's AAD will not open it — the seal binds the envelope.
		expect(() => keyring.decrypt(sealedA, aadFor("room-b"))).toThrow();
	});

	it("refuses to seal for a room it holds no key for", () => {
		const keyring = new RoomKeyring();
		keyring.set("room-a", generateRoomKey());
		expect(() => keyring.encrypt("hi", aadFor("room-b"))).toThrow(/room-b/);
	});

	it("a body without a room binding picks the key only when ONE room is held", () => {
		const single = new RoomKeyring();
		single.set("room-a", generateRoomKey());
		expect(single.decrypt(single.encrypt("still works"))).toBe("still works");

		const double = new RoomKeyring();
		double.set("room-a", generateRoomKey());
		double.set("room-b", generateRoomKey());
		expect(() => double.encrypt("which meeting?")).toThrow(/room binding/);
	});

	it("an empty keyring does nothing", () => {
		const keyring = new RoomKeyring();
		expect(keyring.size).toBe(0);
		expect(keyring.roomIds()).toEqual([]);
		expect(() => keyring.encrypt("hi", aadFor("room-a"))).toThrow();
	});

	it("decode failures fail at set time, not at the first decrypt", () => {
		const keyring = new RoomKeyring();
		expect(() => keyring.set("room-a", "deadbeef")).toThrow(/room key is/);
		expect(keyring.size).toBe(0);
	});
});

describe("RoomKeyring rotation", () => {
	it("the new key seals; old bodies stay readable under the retained key", () => {
		const keyring = new RoomKeyring();
		keyring.set("room", generateRoomKey());
		const oldSealed = keyring.encrypt("before the removal", aadFor("room"));

		keyring.rotate("room", generateRoomKey());
		const newSealed = keyring.encrypt("after the removal", aadFor("room"));

		// Old body still opens (under the retained old key)…
		expect(keyring.decrypt(oldSealed, aadFor("room"))).toBe("before the removal");
		// …new body opens under the new key…
		expect(keyring.decrypt(newSealed, aadFor("room"))).toBe("after the removal");
		// …and the SEAL key is the new one: what a share delivers now.
		const exported = roomKeyringEntries(keyring);
		expect(newSealed.startsWith("agx-enc:v2:")).toBe(true);
		const fresh = new RoomKeyring();
		fresh.set("room", exported.room);
		expect(fresh.decrypt(newSealed, aadFor("room"))).toBe("after the removal");
		// A member who joined AFTER the rotation (holding only the new key)
		// cannot open the old body.
		expect(() => fresh.decrypt(oldSealed, aadFor("room"))).toThrow();
	});

	it("rotating to the same key is a no-op", () => {
		const keyring = new RoomKeyring();
		const key = generateRoomKey();
		keyring.set("room", key);
		keyring.rotate("room", encodeRoomKey(key));
		expect(keyring.roomIds()).toEqual(["room"]);
	});

	it("cannot rotate a room the keyring never keyed", () => {
		const keyring = new RoomKeyring();
		expect(() => keyring.rotate("room", generateRoomKey())).toThrow(/no key/);
	});

	it("set with a new key on an existing room retains the old key too", () => {
		const keyring = new RoomKeyring();
		keyring.set("room", generateRoomKey());
		const oldSealed = keyring.encrypt("v1", aadFor("room"));
		keyring.set("room", generateRoomKey());
		expect(keyring.decrypt(oldSealed, aadFor("room"))).toBe("v1");
	});
});

describe("RoomKeyring forget", () => {
	it("drops the room's keys entirely", () => {
		const keyring = new RoomKeyring();
		keyring.set("room", generateRoomKey());
		const sealed = keyring.encrypt("meeting over", aadFor("room"));
		expect(keyring.forget("room")).toBe(true);
		expect(keyring.forget("room")).toBe(false);
		expect(keyring.size).toBe(0);
		// Forget works when the meeting ends; the sealed history is unreadable
		// HERE (the relay never held the key either way).
		expect(() => keyring.decrypt(sealed, aadFor("room"))).toThrow();
	});

	it("forgetting one room leaves the others alone", () => {
		const keyring = new RoomKeyring();
		keyring.set("room-a", generateRoomKey());
		keyring.set("room-b", generateRoomKey());
		const sealedB = keyring.encrypt("meeting B goes on", aadFor("room-b"));
		keyring.forget("room-a");
		expect(keyring.roomIds()).toEqual(["room-b"]);
		expect(keyring.decrypt(sealedB, aadFor("room-b"))).toBe("meeting B goes on");
	});
});

describe("roomOfAad / entries", () => {
	it("reads the room id from the AAD, and nothing when there is none", () => {
		expect(roomOfAad(aadFor("room-a"))).toBe("room-a");
		expect(roomOfAad(undefined)).toBeUndefined();
		expect(roomOfAad("")).toBeUndefined();
	});

	it("round-trips through the entries form", () => {
		const keyring = roomKeyringFromEntries({ "room-a": encodeRoomKey(generateRoomKey()) });
		const entries = roomKeyringEntries(keyring);
		expect(Object.keys(entries)).toEqual(["room-a"]);
		expect(entries["room-a"]).toMatch(/^[0-9a-f]{64}$/);
		const rebuilt = roomKeyringFromEntries(entries);
		expect(rebuilt.decrypt(keyring.encrypt("hi", aadFor("room-a")), aadFor("room-a"))).toBe("hi");
	});

	it("rejects a malformed entry at load time", () => {
		expect(() => roomKeyringFromEntries({ "room-a": "nope" })).toThrow(/room key is/);
	});
});
