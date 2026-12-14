import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/**
 * Client-side room encryption (BYO key).
 *
 * A Buzz relay is an untrusted courier: it stores and fan-outs every kind:9
 * body it is handed. With a room cipher on the client, the body is sealed
 * BEFORE the event is ever published — the relay relays ciphertext and learns
 * nothing but the social graph (room id, participants, timing, tags). Only
 * members holding the key can read a sealed body:
 *
 * - The key is generated OUTSIDE Buzz (`agx room keygen`, `openssl rand -hex
 *   32`, a secret store) and shared out-of-band — an environment variable
 *   (`AGX_ROOM_KEY`), the agent harness config, or a secret manager. It is
 *   never published, never sent to the relay, never derived from anything on
 *   the wire.
 * - Every member of the room that must READ carries the same key. A human who
 *   needs visibility does not get the key: an agent that holds it reports the
 *   status onward through whatever channel the human has (Slack, email, a
 *   ticket) — the agent decides, per its own output capabilities.
 *
 * The scheme is AES-256-GCM with a fresh 12-byte IV per message. The sealed
 * body is self-describing and versioned:
 *
 *     agx-enc:v2:<base64(iv ‖ auth-tag ‖ ciphertext)>
 *
 * Version 2 (the only seal) binds the FULL event envelope as GCM additional
 * authenticated data — the room's `h`, the kind, the AUTHOR's pubkey, and the
 * `to`/`status` tags. A member who copies a sealed body into a fresh event
 * signed with their own key — same room, different author, different `to`,
 * any later time — produces a body that fails its unseal and arrives
 * `undecryptable` instead. (A first cut bound the room id only; it never
 * shipped, so there is no migration: an `agx-enc:v1:` body simply will not
 * open.)
 *
 * Bodies without the prefix are plaintext and pass through untouched, so a
 * room can be migrating to encryption without anyone locking the door
 * mid-conversation.
 */

/** Prefix that marks a v2 sealed room body: the AAD binds the event envelope
 * (room id, kind, author pubkey, `to`, `status` — see room.ts). */
export const ROOM_SEAL_PREFIX = "agx-enc:v2:";

/** AES-256 key length in bytes: 32. */
export const ROOM_KEY_BYTES = 32;
/** GCM nonce length in bytes: fresh IV per message, never reused. */
const IV_BYTES = 12;
/** GCM auth tag length in bytes. */
const TAG_BYTES = 16;

/** A room body sealant. Room traffic runs through it when a client is built
 * with one (`BuzzClientOptions.roomCipher`); the room layer applies it to
 * kind:9 content only — management events (9007/9000/9002) stay bare, since
 * the relay itself must read their tags to run the room. */
export interface RoomCipher {
	/** Seal a body. `aad` binds the ciphertext to a context — the room's `h`. */
	encrypt(plaintext: string, aad?: string): string;
	/** Open a body sealed by the matching encryptor. A body WITHOUT the
	 * {@link ROOM_SEAL_PREFIX} prefix is returned as-is (plaintext
	 * passthrough); a prefixed body that will not open under this key and
	 * `aad` throws. */
	decrypt(payload: string, aad?: string): string;
}

/** A fresh 32-byte room key: hex-encode it ({@link encodeRoomKey}) and share
 * it out-of-band with every member that must read the room. */
export function generateRoomKey(): Uint8Array {
	return new Uint8Array(randomBytes(ROOM_KEY_BYTES));
}

/** A room key as 64 lowercase hex characters — what `agx room keygen` prints
 * and what `AGX_ROOM_KEY` carries. */
export function encodeRoomKey(key: Uint8Array): string {
	if (key.length !== ROOM_KEY_BYTES) {
		throw new Error(`A room key is exactly ${ROOM_KEY_BYTES} bytes; got ${key.length}.`);
	}
	return Buffer.from(key).toString("hex");
}

/** Parse a room key as 64 hex characters, or as 32 bytes of base64 /
 * base64url (what `openssl rand -base64 32` writes). Throws with the format
 * spelled out on anything else — a truncated key must fail at load time, not
 * at the first decrypt. */
export function decodeRoomKey(input: string): Uint8Array {
	const text = input.trim();
	if (/^[0-9a-fA-F]{64}$/.test(text)) {
		const key = new Uint8Array(Buffer.from(text, "hex"));
		if (key.length === ROOM_KEY_BYTES) {
			return key;
		}
	}
	const base64 = text.replace(/-/g, "+").replace(/_/g, "/");
	if (/^[A-Za-z0-9+/]{43}={0,2}$/.test(base64)) {
		const bytes = Buffer.from(base64, "base64");
		if (bytes.length === ROOM_KEY_BYTES) {
			return new Uint8Array(bytes);
		}
	}
	throw new Error(
		`a room key is ${ROOM_KEY_BYTES} random bytes: 64 hex characters, or 32 bytes of base64/base64url`,
	);
}

/** Whether a body claims to be sealed (prefixed) — whether it can be READ is
 * a question only a cipher can answer. */
export function isEncryptedRoomText(payload: string): boolean {
	return payload.startsWith(ROOM_SEAL_PREFIX);
}

/** The AES-256-GCM {@link RoomCipher} for a 32-byte key. */
export function aesRoomCipher(key: Uint8Array): RoomCipher {
	if (key.length !== ROOM_KEY_BYTES) {
		throw new Error(`A room key is exactly ${ROOM_KEY_BYTES} bytes; got ${key.length}.`);
	}
	return {
		encrypt(plaintext: string, aad?: string): string {
			const iv = randomBytes(IV_BYTES);
			const seal = createCipheriv("aes-256-gcm", key, iv);
			if (aad !== undefined) {
				seal.setAAD(Buffer.from(aad, "utf8"));
			}
			// The auth tag exists only after final() — Node's GCM contract.
			const ciphertext = Buffer.concat([seal.update(Buffer.from(plaintext, "utf8")), seal.final()]);
			const blob = Buffer.concat([iv, seal.getAuthTag(), ciphertext]);
			return ROOM_SEAL_PREFIX + blob.toString("base64");
		},
		decrypt(payload: string, aad?: string): string {
			if (!isEncryptedRoomText(payload)) {
				return payload;
			}
			// Fail with a message that never quotes the body: it is ciphertext
			// (base64 noise at best, a secret at worst).
			const fail = (why: string): Error =>
				new Error(`the sealed room body will not open: ${why}`);
			const blob = Buffer.from(payload.slice(ROOM_SEAL_PREFIX.length), "base64");
			if (blob.length < IV_BYTES + TAG_BYTES) {
				throw fail("truncated");
			}
			const open = createDecipheriv("aes-256-gcm", key, blob.subarray(0, IV_BYTES));
			if (aad !== undefined) {
				open.setAAD(Buffer.from(aad, "utf8"));
			}
			open.setAuthTag(blob.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
			try {
				return Buffer.concat([
					open.update(blob.subarray(IV_BYTES + TAG_BYTES)),
					open.final(),
				]).toString("utf8");
			} catch {
				// Wrong key, tampered body, or a body moved between rooms (the
				// room id is bound as AAD). All are "not for this reader".
				throw fail("wrong key, or the body was not sealed for this room");
			}
		},
	};
}
