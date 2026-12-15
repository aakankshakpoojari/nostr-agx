import { describe, expect, it } from "vitest";
import {
	ROOM_SEAL_PREFIX,
	aesRoomCipher,
	decodeRoomKey,
	encodeRoomKey,
	generateRoomKey,
	isEncryptedRoomText,
} from "./cipher.js";

describe("generateRoomKey", () => {
	it("makes 32 bytes, and never the same key twice", () => {
		const a = generateRoomKey();
		const b = generateRoomKey();
		expect(a).toHaveLength(32);
		expect(b).toHaveLength(32);
		expect(Array.from(a)).not.toEqual(Array.from(b));
	});
});

describe("encodeRoomKey / decodeRoomKey", () => {
	it("round-trips hex", () => {
		const key = generateRoomKey();
		const text = encodeRoomKey(key);
		expect(text).toMatch(/^[0-9a-f]{64}$/);
		expect(Array.from(decodeRoomKey(text))).toEqual(Array.from(key));
	});

	it("accepts upper-case hex, base64 and base64url", () => {
		const key = generateRoomKey();
		const base64 = Buffer.from(key).toString("base64"); // 44 chars, one pad
		const base64url = Buffer.from(key).toString("base64url"); // 43 chars
		expect(Array.from(decodeRoomKey(base64))).toEqual(Array.from(key));
		expect(Array.from(decodeRoomKey(base64url))).toEqual(Array.from(key));
		expect(Array.from(decodeRoomKey(encodeRoomKey(key).toUpperCase()))).toEqual(Array.from(key));
	});

	it("trims surrounding whitespace (a pasted key often carries one)", () => {
		const key = generateRoomKey();
		expect(Array.from(decodeRoomKey(`  ${encodeRoomKey(key)}\n`))).toEqual(Array.from(key));
	});

	it("rejects everything that is not a 32-byte key", () => {
		for (const bad of [
			"", // empty
			"deadbeef", // too short, looks hex
			`${"ab".repeat(31)}`, // 62 hex chars = 31 bytes
			Buffer.from("only 16 bytes!!").toString("hex"), // 32 hex chars = 16 bytes
			"abc", // neither hex nor base64 of 32 bytes
		]) {
			expect(() => decodeRoomKey(bad), JSON.stringify(bad)).toThrow(/room key is/);
		}
	});
});

describe("aesRoomCipher", () => {
	const key = generateRoomKey();
	const cipher = aesRoomCipher(key);
	const OTHER_KEY = generateRoomKey();

	it("seals a body so the plaintext never rides along", () => {
		const sealed = cipher.encrypt("invoice 42 paid — do not relay-read", "room-1");
		expect(sealed.startsWith(ROOM_SEAL_PREFIX)).toBe(true);
		expect(sealed).not.toContain("invoice 42");
		expect(sealed).not.toContain("relay-read");
	});

	it("round-trips a body", () => {
		const text = "Alice: handoff accepted, working";
		expect(cipher.decrypt(cipher.encrypt(text, "room-1"), "room-1")).toBe(text);
	});

	it("uses a fresh IV every time — same body, different ciphertext", () => {
		expect(cipher.encrypt("same text", "room-1")).not.toBe(cipher.encrypt("same text", "room-1"));
	});

	it("binds the AAD: a body lifted to another room will not open", () => {
		const sealed = cipher.encrypt("for room-1 only", "room-1");
		expect(() => cipher.decrypt(sealed, "room-2")).toThrow(/will not open/);
	});

	it("does not open under the wrong key", () => {
		const sealed = cipher.encrypt("not for you", "room-1");
		expect(() => aesRoomCipher(OTHER_KEY).decrypt(sealed, "room-1")).toThrow(/will not open/);
	});

	it("does not open a tampered body", () => {
		const sealed = cipher.encrypt("intact", "room-1");
		const blob = Buffer.from(sealed.slice(ROOM_SEAL_PREFIX.length), "base64");
		blob[blob.length - 1] ^= 1;
		const tampered = ROOM_SEAL_PREFIX + blob.toString("base64");
		expect(() => cipher.decrypt(tampered, "room-1")).toThrow(/will not open/);
	});

	it("rejects a truncated body instead of throwing low-level noise", () => {
		expect(() => cipher.decrypt(ROOM_SEAL_PREFIX + "aGk=", "room-1")).toThrow(/truncated/);
	});

	it("an `agx-enc:v1:` body never opens: that seal never shipped, and the only binding is the envelope", () => {
		// A v1-prefixed body (the abandoned h-only scheme) is not a recognized
		// seal: it must not fall back to the looser binding.
		expect(isEncryptedRoomText(ROOM_SEAL_PREFIX.replace(":v2:", ":v1:") + "AAAA")).toBe(false);
	});

	it("passes plaintext through untouched (rooms may mix senders while migrating)", () => {
		expect(cipher.decrypt("a plain coordination line")).toBe("a plain coordination line");
		expect(isEncryptedRoomText("a plain coordination line")).toBe(false);
		expect(isEncryptedRoomText(cipher.encrypt("x", "h"))).toBe(true);
	});

	it("refuses a key that is not 32 bytes", () => {
		expect(() => aesRoomCipher(new Uint8Array(16))).toThrow(/32 bytes/);
	});
});
