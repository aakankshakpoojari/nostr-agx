import { aesRoomCipher, decodeRoomKey, encodeRoomKey, generateRoomKey, ROOM_KEY_BYTES, type RoomCipher } from "./cipher.js";

/**
 * The room keyring: one key per room id (`h`), several rooms at once.
 *
 * PR #129 seals room bodies with ONE deployment key (`AGX_ROOM_KEY`) — between
 * two companies sharing a relay, that single key would let the other company
 * read every room. The keyring makes the key PER ROOM: a client holds a key
 * for each meeting it is in, and the room's `h` — which every sealed body's
 * AAD carries (see `roomSealAad`) — picks which key seals and opens it. Ella
 * in two meetings holds two keys and leaks neither to the other.
 *
 * Rotation: `rotate()` keeps the OUTGOING key for decryption only and makes
 * the new key the one that seals. Old bodies stay readable under the old key
 * (the seal binds the envelope, not the keyring's state); a member who was
 * REMOVED and never receives the new key reads everything sealed before their
 * removal — that is inherent to symmetric seals already on the relay — and
 * nothing after it. `forget()` drops a room's keys entirely, for a meeting
 * that has ended.
 *
 * Hygiene: a key entered here is never logged, never printed, never put in
 * argv by this module; the CLI resolves keys from the environment, a secret
 * store or stdin and remembers them for redaction (NOS-1).
 */

/** AAD separator used by `roomSealAad` — the room's `h` is the first field. */
const AAD_SEPARATOR = "\u001f";

/** The room id an AAD binds, when the caller supplied one. */
export function roomOfAad(aad?: string): string | undefined {
	if (aad === undefined) {
		return undefined;
	}
	const h = aad.split(AAD_SEPARATOR, 1)[0];
	return h === "" ? undefined : h;
}

/** One room's keyring entry: the key that SEALS new bodies, plus the keys a
 * decryption may still TRY — at minimum the seal key itself, and after a
 * rotation the outgoing key, so sealed history stays readable. */
interface RoomKeys {
	/** Seals new bodies for this room. */
	encryptKey: Uint8Array;
	/** Decryption candidates: the encrypt key plus every retained old key
	 * (oldest last). Kept small on purpose — a keyring is a handful of live
	 * meetings, not an archive. */
	decryptKeys: Uint8Array[];
}

/** The per-room keyring behind client-side room encryption. Implements
 * {@link RoomCipher} directly, so it drops into `BuzzClientOptions.roomCipher`
 * and every existing seal/open path (postStatus, subscribeRoom,
 * readRoomHistory) works per room with no other change: the AAD's first field
 * — the room's `h` — selects the key. */
export class RoomKeyring implements RoomCipher {
	private readonly rooms = new Map<string, RoomKeys>();

	/** Number of rooms the keyring holds keys for. */
	get size(): number {
		return this.rooms.size;
	}

	/** The room ids this keyring holds (no key material — encode nothing here). */
	roomIds(): string[] {
		return [...this.rooms.keys()].sort();
	}

	/** Whether the keyring can SEAL for this room (a decrypt-only retained key
	 * does not count: `rotate` keeps the old key for reading only). */
	canEncrypt(h: string): boolean {
		return this.rooms.has(h);
	}

	/** Whether the keyring can OPEN for this room (any key, seal or retained). */
	canDecrypt(h: string): boolean {
		const entry = this.rooms.get(h);
		return entry !== undefined && entry.decryptKeys.length > 0;
	}

	/** Whether `key` is a RETAINED (decrypt-only) key for this room — the
	 * fingerprint of a STALE re-delivery: an old share arriving again (the
	 * two-day inbox window re-covers it on every poll; a reconnect
	 * re-subscribes) AFTER a rotation must not re-arm the old key over the
	 * new one. */
	isRetired(h: string, key: Uint8Array | string): boolean {
		const entry = this.rooms.get(h);
		if (!entry) {
			return false;
		}
		const bytes = typeof key === "string" ? decodeRoomKey(key) : key;
		return !sameBytes(entry.encryptKey, bytes) && entry.decryptKeys.some((k) => sameBytes(k, bytes));
	}

	/** Set (or replace) the seal key for a room. The key is copied on the way
	 * in, so a caller's buffer is never aliased. Accepts raw 32 bytes or the
	 * hex/base64 text `AGX_ROOM_KEY` carries. Returns whether the room's SEAL
	 * key actually changed (a re-share of the same key is a no-op). */
	set(h: string, key: Uint8Array | string): boolean {
		const bytes = typeof key === "string" ? decodeRoomKey(key) : copy(key);
		const existing = this.rooms.get(h);
		if (existing) {
			// Re-seal with a different key: the outgoing one stays decryptable —
			// bodies already sealed under it do not re-encrypt themselves.
			if (sameBytes(existing.encryptKey, bytes)) {
				return false;
			}
			existing.decryptKeys = dedupe([...existing.decryptKeys, existing.encryptKey, bytes]);
			existing.encryptKey = bytes;
			return true;
		}
		this.rooms.set(h, { encryptKey: bytes, decryptKeys: [bytes] });
		return true;
	}

	/** Forget a room's keys entirely — the meeting ended (or the member was
	 * removed and re-joined under a key this client will receive afresh).
	 * Sealed history for that room becomes unreadable HERE; the relay never
	 * held the key in the first place. */
	forget(h: string): boolean {
		return this.rooms.delete(h);
	}

	/** Rotate a room's key: `newKey` seals from now on; the outgoing key is
	 * retained for DECRYPTION ONLY, so old bodies stay readable while every
	 * new body is sealed under the key the remaining members hold. Throws when
	 * the room is not in the keyring yet — rotation rotates an existing key,
	 * it does not conjure history for a room this client never keyed. */
	rotate(h: string, newKey: Uint8Array | string): void {
		const bytes = typeof newKey === "string" ? decodeRoomKey(newKey) : copy(newKey);
		const existing = this.rooms.get(h);
		if (!existing) {
			throw new Error(`cannot rotate the key for room "${h}": this keyring holds no key for it — set one first`);
		}
		if (sameBytes(existing.encryptKey, bytes)) {
			return; // same key "rotated" is a no-op, not a retention event
		}
		existing.decryptKeys = dedupe([...existing.decryptKeys, existing.encryptKey, bytes]);
		existing.encryptKey = bytes;
	}

	/** A fresh key for a room, sealed from now on (the share command's raw
	 * material). */
	generate(h: string): Uint8Array {
		const key = generateRoomKey();
		this.set(h, key);
		return key;
	}

	/** The key this keyring would seal a room with, as 64 hex characters —
	 * what a share command delivers to the members. Throws for a room the
	 * keyring cannot seal for: the caller must not fall back to some other
	 * key silently. */
	encodeFor(h: string): string {
		const entry = this.rooms.get(h);
		if (!entry) {
			throw new Error(`no key in the keyring for room "${h}"`);
		}
		return encodeRoomKey(entry.encryptKey);
	}

	/** Pick a cipher for one room, by the room's `h` — for callers (like a
	 * custom sink) that know the room. */
	cipherFor(h: string): RoomCipher | undefined {
		const entry = this.rooms.get(h);
		return entry ? aesRoomCipher(entry.encryptKey) : undefined;
	}

	// The RoomCipher surface: the AAD's room id picks the key.

	encrypt(plaintext: string, aad?: string): string {
		const entry = this.entryFor(aad, "seal");
		return aesRoomCipher(entry.encryptKey).encrypt(plaintext, aad);
	}

	decrypt(payload: string, aad?: string): string {
		const entry = this.entryFor(aad, "open");
		// Try the room's candidates in turn — the seal key first, then any key
		// a rotation retained: an old body stays readable after a rotation
		// without the new key ever having sealed it.
		let firstError: unknown;
		for (const key of entry.decryptKeys) {
			try {
				return aesRoomCipher(key).decrypt(payload, aad);
			} catch (error) {
				firstError ??= error;
			}
		}
		throw firstError ?? new Error("the sealed room body will not open: no key to try");
	}

	/** Resolve the keyring entry an operation needs. Rules:
	 * - an AAD naming a room this keyring holds → that room's key(s);
	 * - NO room in the AAD and exactly one room held → that room (a single-key
	 *   client behaves like the old single-cipher path);
	 * - anything else (an unknown room, no AAD with several held, an empty
	 *   keyring) → throw, loudly: silently using the wrong meeting's key would
	 *   leak one meeting into another. */
	private entryFor(aad: string | undefined, what: "seal" | "open"): RoomKeys {
		const h = roomOfAad(aad);
		if (h !== undefined) {
			const entry = this.rooms.get(h);
			if (!entry) {
				throw new Error(
					`no room key in the keyring for room "${h}": ${what === "seal" ? "sealing" : "opening"} a body needs the key that room's members hold`,
				);
			}
			return entry;
		}
		if (this.rooms.size === 1) {
			return [...this.rooms.values()][0];
		}
		throw new Error(
			`a body without a room binding cannot pick a key: this keyring holds ${this.rooms.size} room keys, so the AAD must name the room`,
		);
	}
}

/** Build a keyring from a room-id → key-text record (the profile's `roomKeys`
 * config, a secret store's JSON export). A malformed key for ANY room fails
 * here, at load time — never mid-conversation.
 *
 * `retired` (room id → outgoing keys, the profile's `roomKeysRetired`) arms
 * each room's old keys for DECRYPTION ONLY, so a keyring rebuilt after a
 * restart still recognizes a rotation's stale re-delivery (`isRetired`) —
 * the ordering guard a fresh process otherwise has no memory of. Only rooms
 * that still hold a seal key are seeded; a retired-only room cannot be
 * represented without conjuring a seal key. */
export function roomKeyringFromEntries(
	entries: Record<string, string>,
	retired?: Record<string, string[]>,
): RoomKeyring {
	const keyring = new RoomKeyring();
	for (const [h, text] of Object.entries(entries)) {
		keyring.set(h, text);
		const oldKeys = retired?.[h] ?? [];
		// Rotate through the retired keys oldest-last: `rotate` retains the
		// outgoing key for decryption and seals under the next, ending on the
		// current entry — every old key decrypt-only, the stored key sealing.
		for (const oldKey of oldKeys) {
			try {
				keyring.rotate(h, oldKey);
			} catch {
				// A malformed retired key must not fail the whole keyring: it is
				// decrypt-only material, and a bad candidate just never opens.
			}
		}
		if (oldKeys.length > 0) {
			// The rotate chain left the LAST retired key sealing; put the stored
			// entry back on top.
			keyring.rotate(h, entries[h]);
		}
	}
	return keyring;
}

/** The entries form of a keyring (room id → 64-hex), for durable storage.
 * Callers own where this lands — it is key material in text form. */
export function roomKeyringEntries(keyring: RoomKeyring): Record<string, string> {
	const entries: Record<string, string> = {};
	for (const h of keyring.roomIds()) {
		entries[h] = keyring.encodeFor(h);
	}
	return entries;
}

function copy(key: Uint8Array): Uint8Array {
	if (key.length !== ROOM_KEY_BYTES) {
		throw new Error(`A room key is exactly ${ROOM_KEY_BYTES} bytes; got ${key.length}.`);
	}
	return new Uint8Array(key);
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
	return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

function dedupe(keys: Uint8Array[]): Uint8Array[] {
	const unique: Uint8Array[] = [];
	for (const key of keys) {
		if (!unique.some((k) => sameBytes(k, key))) {
			unique.push(key);
		}
	}
	return unique;
}
