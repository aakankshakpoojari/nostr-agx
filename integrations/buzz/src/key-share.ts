import {
	createRumor,
	MESSAGE_KIND,
	normalizePubkey,
	type AgxSigner,
	unwrapRumor,
	wrapRumor,
	type Rumor,
} from "@nostr-agx/nostr";
import type { Event } from "nostr-tools";
import { decodeRoomKey, encodeRoomKey, ROOM_KEY_BYTES } from "./cipher.js";
/**
 * Per-meeting room key share over the encrypted 1:1 transport.
 *
 * A room key is generated OUTSIDE Buzz and must never reach the relay — not
 * the Buzz room relay, and not any other relay in the clear. The delivery is
 * AGX's existing point-to-point transport, NIP-59 gift wrap: the key rides a
 * kind-3838 rumor, NIP-44-encrypted into a kind-13 seal to the recipient, and
 * the seal into a one-time-keyed kind-1059 wrap. A relay of either kind sees
 * an opaque blob addressed to one pubkey; the Buzz relay sees nothing at all.
 *
 * The key share is NOT a task envelope: the rumor carries a
 * `room-key-share` discriminator tag and its content is a small JSON object,
 * so a room-message parser never mistakes it for prose and a task router
 * never mistakes it for a request.
 *
 * Only allowlisted peers receive it. The allowlist is the caller's decision —
 * the CLI passes the room's own member list from the local mapping, so a
 * member who was removed (and re-staffed) is refused until they are put back.
 * The REFUSAL is loud, on the sender's side: a typo'd npub or a non-member
 * must not silently get nothing.
 */

/** The rumor tag that marks a key share, and keeps it out of the task and
 * room-message parsers. */
export const ROOM_KEY_SHARE_TAG = "room-key-share";

/** Version of the share content shape. */
const SHARE_VERSION = 1;

/** The JSON a kind-3838 key-share rumor carries in `content`. */
export interface RoomKeyShareContent {
	v: number;
	/** The room's `h` id — the keyring entry this key belongs to. */
	room: string;
	/** The AES-256 room key, 64 hex characters. */
	key: string;
}

/** A delivered (or refused) share, per recipient. */
export interface KeyShareDelivery {
	/** Recipient, as the caller named it (npub or hex). */
	recipient: string;
	/** Hex pubkey it was normalized to. */
	pubkey: string;
	/** The gift wrap's event id — the transport-level receipt. */
	wrapId: string;
}

export interface KeyShareRefusal {
	recipient: string;
	pubkey: string | null;
	/** Why this peer got nothing: never key material. */
	reason: string;
}

export interface ShareRoomKeyResult {
	delivered: KeyShareDelivery[];
	refused: KeyShareRefusal[];
}

/** The rumor for one recipient: kind 3838, unsigned, tagged, content JSON.
 * `wrapRumor` signs the seal around it; the rumor itself proves nothing on
 * its own — that is the NIP-59 design. */
export function createKeyShareRumor(params: {
	senderPubkey: string;
	room: string;
	/** 32 raw bytes or the hex/base64 text a key travels as. */
	key: Uint8Array | string;
	recipientPubkey: string;
	nowSec: number;
}): Rumor {
	const key = typeof params.key === "string" ? decodeRoomKey(params.key) : params.key;
	if (key.length !== ROOM_KEY_BYTES) {
		throw new Error(`a room key is exactly ${ROOM_KEY_BYTES} bytes; got ${key.length}`);
	}
	const content: RoomKeyShareContent = {
		v: SHARE_VERSION,
		room: params.room,
		key: encodeRoomKey(key),
	};
	return createRumor({
		pubkey: params.senderPubkey,
		kind: MESSAGE_KIND,
		tags: [
			["t", ROOM_KEY_SHARE_TAG],
			["h", params.room],
			// unwrapRumor insists the rumor names its recipient — the same check
			// that keeps a re-addressed task wrap from being opened by us.
			["p", params.recipientPubkey],
		],
		content: JSON.stringify(content),
		nowSec: params.nowSec,
	});
}

/**
 * Deliver a room's key to named members over the 1:1 transport. One gift wrap
 * per recipient (the wrap is sealed to one pubkey). Recipients are npubs or
 * hex; a recipient NOT on the allowlist is refused, not silently skipped.
 *
 * `publish` delivers each wrap — the transport's gift-wrap publish path
 * (NIP-65: the recipient's advertised relays ∪ ours). No relay can read what
 * it stores; the key is inside three layers of NIP-44.
 *
 * The key itself is never returned in the result and never logged — the
 * caller already holds it.
 */
export async function shareRoomKey(params: {
	signer: AgxSigner;
	room: string;
	key: Uint8Array | string;
	/** Recipients as npub1… or hex, exactly as the caller names them. */
	recipients: string[];
	/** Hex pubkeys allowed to receive this key — the room's members. */
	allowlist: string[];
	/** Publish one wrap: `(wrap, recipientHex)`. The 1:1 transport's
	 * `publishGiftWrap` is the expected implementation. */
	publish: (wrap: Event, recipientPubkey: string) => Promise<unknown>;
	nowSec?: number;
}): Promise<ShareRoomKeyResult> {
	if (params.recipients.length === 0) {
		throw new Error("shareRoomKey needs at least one recipient");
	}
	if (params.allowlist.length === 0) {
		throw new Error(
			"shareRoomKey refuses to run against an empty allowlist: name the room's members, or a typo would hand the key to a stranger",
		);
	}
	const senderPubkey = await params.signer.getPublicKey();
	const allowed = new Set(params.allowlist);
	const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
	const delivered: KeyShareDelivery[] = [];
	const refused: KeyShareRefusal[] = [];
	for (const recipient of params.recipients) {
		const hex = normalizePubkey(recipient);
		if (!hex) {
			refused.push({ recipient, pubkey: null, reason: "not a valid npub or hex pubkey" });
			continue;
		}
		if (!allowed.has(hex)) {
			refused.push({ recipient, pubkey: hex, reason: "not on the room's member list" });
			continue;
		}
		const rumor = createKeyShareRumor({
			senderPubkey,
			room: params.room,
			key: params.key,
			recipientPubkey: hex,
			nowSec,
		});
		const wrap = await wrapRumor({ signer: params.signer, rumor, recipientPubkey: hex, nowSec });
		await params.publish(wrap, hex);
		delivered.push({ recipient, pubkey: hex, wrapId: wrap.id });
	}
	return { delivered, refused };
}

/** A successfully received share: who sent it, which room, which key. */
export interface ReceivedKeyShare {
	kind: "received";
	/** Hex pubkey of the sender, proven by the seal's signature. */
	from: string;
	room: string;
	key: Uint8Array;
	/** The outer wrap's id (the transport identity of this delivery). */
	wrapId: string;
	/** The share rumor's mint time (inside the seal — the wrap's backdating
	 * does not touch it): the receiver's ordering signal. */
	at: number;
}

export type KeyShareRefused = {
	kind: "refused";
	/** Never key material — a refusal reason and the sender it names. */
	reason: string;
	from: string | null;
};

export type ReceiveKeyShareResult = ReceivedKeyShare | KeyShareRefused | null;

/**
 * Open a gift wrap and take the room key out of it, or refuse.
 *
 * - `null`: not a gift wrap / will not open — not ours, or junk. Not a
 *   security event; the caller treats it like any other unopenable wrap.
 * - `refused`: it opened, it IS a key share, but it must not be accepted —
 *   the sender is not on OUR allowlist (a member we do not recognize, or a
 *   stranger who learned our npub). The key is dropped, never stored.
 * - the share: `from`, `room` and the raw key bytes.
 *
 * The allowlist is the RECEIVING side's own list of peers it does business
 * with (the CLI passes the profile's allowlisted pubkeys): default-deny holds
 * here too, and a key arriving from outside it is an attack, not a delivery.
 */
export async function receiveKeyShare(params: {
	signer: AgxSigner;
	/** The gift-wrap event, as a subscription or inbox poll delivered it. */
	event: Event;
	/** Hex pubkeys whose key shares this client accepts. */
	allowlist: string[];
}): Promise<ReceiveKeyShareResult> {
	const unwrapped = await unwrapRumor({ signer: params.signer, event: params.event });
	if (!unwrapped) {
		return null;
	}
	const refused = (reason: string): KeyShareRefused => ({ kind: "refused", reason, from: unwrapped.from });
	const rumor = unwrapped.rumor;
	if (!rumor.tags.some((t) => t[0] === "t" && t[1] === ROOM_KEY_SHARE_TAG)) {
		// A task/message rumor, not a key share: the caller's own message
		// pipeline handles those.
		return null;
	}
	const allowed = new Set(params.allowlist);
	if (!allowed.has(unwrapped.from)) {
		return refused(
			`key share from a peer not on this profile's allowlist (${unwrapped.from.slice(0, 8)}…) — dropped, never stored`,
		);
	}
	let content: unknown;
	try {
		content = JSON.parse(rumor.content);
	} catch {
		return refused("key share content is not JSON — dropped");
	}
	const parsed = parseKeyShareContent(content);
	if (!parsed.ok) {
		return refused(parsed.reason);
	}
	return { kind: "received", from: unwrapped.from, room: parsed.room, key: decodeRoomKey(parsed.key), wrapId: params.event.id, at: rumor.created_at };
}

/** Parse and validate a key-share rumor's content. Kept here (not in the
 * transport) — the transport stays agnostic of what a rumor means; the room
 * layer owns this format. */
export function parseKeyShareContent(content: unknown):
	| { ok: true; room: string; key: string }
	| { ok: false; reason: string } {
	if (!content || typeof content !== "object" || Array.isArray(content)) {
		return { ok: false, reason: "key share content is not an object" };
	}
	const record = content as Record<string, unknown>;
	if (record.v !== SHARE_VERSION) {
		return { ok: false, reason: `unsupported key share version ${String(record.v)}` };
	}
	if (typeof record.room !== "string" || record.room === "") {
		return { ok: false, reason: "key share names no room" };
	}
	if (typeof record.key !== "string") {
		return { ok: false, reason: "key share carries no key" };
	}
	try {
		decodeRoomKey(record.key);
	} catch {
		return { ok: false, reason: "the key in the share is not a 32-byte room key" };
	}
	return { ok: true, room: record.room, key: record.key };
}

/**
 * Take a key share out of an unwrapped gift wrap, or null when the rumor is
 * anything else (a task message, a receipt). Validation only — the allowlist
 * decision is the host's/client's. What a {@link BuzzClient} feeds this: the
 * transport's generic `onGiftWrap` hook, which hands over every unwrapped
 * gift-wrap rumor that did not route as a message or receipt.
 */
export function openKeyShareRumor(unwrapped: {
	from: string;
	rumor: { tags: string[][]; content: string; created_at?: number };
	wrapId: string;
}): { from: string; room: string; key: string; wrapId: string; at?: number } | null {
	if (!unwrapped.rumor.tags.some((t) => t[0] === "t" && t[1] === ROOM_KEY_SHARE_TAG)) {
		return null;
	}
	let content: unknown;
	try {
		content = JSON.parse(unwrapped.rumor.content);
	} catch {
		return null;
	}
	const parsed = parseKeyShareContent(content);
	if (!parsed.ok) {
		return null;
	}
	return {
		from: unwrapped.from,
		room: parsed.room,
		key: parsed.key,
		wrapId: unwrapped.wrapId,
		// The RUMOR's mint time (inside the seal, so the wrap's backdating does
		// not touch it): the ordering signal a receiver uses to never let an
		// older share re-arm over a newer one. Optional — a caller without it
		// loses only the ordering guard, not the decision.
		at: typeof unwrapped.rumor.created_at === "number" ? unwrapped.rumor.created_at : undefined,
	};
}

