import type { AgxLogger } from "@nostr-agx/core";
import { type AgxSigner, type UnwrappedRumor } from "@nostr-agx/nostr";
import { type Event, type EventTemplate, type Filter, getEventHash, verifyEvent } from "nostr-tools";
import WebSocket from "ws";
import type { RoomCipher } from "./cipher.js";
import { decodeRoomKey } from "./cipher.js";
import { openKeyShareRumor } from "./key-share.js";
import { RoomKeyring, roomKeyringFromEntries } from "./keyring.js";
import { attestationAuthTag, type OwnerAttestation } from "./owner-attestation.js";

/**
 * A WebSocket client for a self-hosted Buzz relay.
 *
 * Buzz is used AS-IS: this speaks standard NIP-42 (auth challenge/response) and
 * NIP-01 (EVENT/REQ/OK/EOSE/CLOSED) to it — nothing Buzz-specific. Room
 * semantics live in `room.ts`; this file only knows how to hold a connection:
 *
 * - respond to the relay's NIP-42 challenge with a signed kind:22242 event;
 * - publish an event and resolve (or reject) with the relay's `OK` reply,
 *   including the relay's message and any extra OK tags;
 * - subscribe with `#h`-scoped REQ filters and deliver live events;
 * - reconnect on close with bounded backoff and re-issue every subscription.
 *
 * Buzz sends its AUTH challenge immediately after the socket opens and closes
 * the connection if it is not answered within 5 s, so the challenge is answered
 * before `connect()` resolves. Relays that never challenge are supported too:
 * `connect()` stops waiting after a short grace period.
 */

/** NIP-42 auth event kind. */
export const AUTH_KIND = 22242;

/** How long a connect (socket open + challenge round-trip or grace) may take. */
export const CONNECT_TIMEOUT_MS = 8_000;
/** How long a publish may wait for its `OK`. */
export const OP_TIMEOUT_MS = 8_000;
/** Buzz closes an unanswered challenge after 5 s (`AUTH_TIMEOUT`); answer well
 * inside that. Also bounds how long `connect()` waits for a challenge from a
 * relay that does not send one up front. */
export const AUTH_GRACE_MS = 3_000;
/** Backoff between reconnect attempts: doubles from this to the cap. */
export const RECONNECT_BASE_DELAY_MS = 1_000;
export const RECONNECT_MAX_DELAY_MS = 10_000;

/** One `["OK", id, ok, message, ...tags]` reply from the relay. */
export interface RelayOk {
	/** The event id the reply answers. */
	eventId: string;
	/** Whether the relay accepted and stored the event. */
	ok: boolean;
	/** The relay's message — for Buzz's kind:9000, `members: {…}` JSON. */
	message: string;
	/** Extra tags the relay attached to the OK, if any. */
	tags: string[][];
}

export interface SubscribeHandlers {
	/** Every event the relay matches to this subscription, live ones included. */
	onevent(event: Event): void | Promise<void>;
	/** The first EOSE: the stored history is handed over. */
	oneose?(): void;
	/** The relay CLOSED the subscription (a standing refusal, or the socket died;
	 * a dead socket also triggers a reconnect, which re-issues the REQ). */
	onclosed?(reason: string): void;
}

export interface Subscription {
	/** The subscription id (client-generated, `buzz-` prefixed). */
	id: string;
	/** Tell the relay to stop sending; forget the subscription. */
	close(): void;
}

export interface BuzzClientOptions {
	/** The relay WebSocket URL, e.g. `wss://localhost:3000`. */
	url: string;
	/** Signs the NIP-42 AUTH event and every published event. */
	signer: AgxSigner;
	logger?: AgxLogger;
	/** A WHATWG-compatible WebSocket constructor. Defaults to the `ws` package;
	 * tests inject a fake. */
	wsImpl?: unknown;
	/** CA certificate(s) to trust for a `wss://` relay (a self-hosted relay
	 * behind a TLS terminator with a private CA). Ignored for plain `ws://`. */
	ca?: TlsCa;
	/** Reconnect on close (default true). */
	reconnect?: boolean;
	/** Client-side room encryption (BYO key). Held for the room layer, which
	 * seals kind:9 bodies before publish and opens inbound ones; this client
	 * itself never interprets it. The key is generated out-of-band and is
	 * never sent to the relay — with a cipher set, the relay only ever relays
	 * ciphertext. */
	roomCipher?: RoomCipher;
	/** Hex pubkey of the signer's identity. With a `roomCipher` set, the v2
	 * seal binds it into every body's AAD so a member cannot re-post a sealed
	 * body under their own key or tags. Required to SEAL with a cipher; a
	 * read-only client may omit it. */
	pubkey?: string;
	/** NIP-OA owner attestation (see owner-attestation.ts): the OWNER
	 * authorizes THIS agent key to publish under its own authorship. Carried
	 * as an `auth` tag on the NIP-42 AUTH event (kind 22242), so a relay's
	 * membership gate can admit the agent through its owner's membership —
	 * no per-agent admission at the relay, room staffing governs the rest.
	 * Reused on every (re)connect. */
	ownerAttestation?: OwnerAttestation;
	/**
	 * Per-room key-share ingestion over the host's 1:1 transport (AGX room
	 * collaboration). The transport is injected, and stays agnostic: it only
	 * reports every gift-wrap rumor that opened for this identity but did not
	 * route as a message or a receipt (`NostrTransport.onGiftWrap`); THIS
	 * client owns the format and the policy — recognize the key share, refuse
	 * senders outside the allowlist, arm the key live, and hand the decision
	 * to the host for durable storage. Sealed with `seed`, the client also
	 * replaces `roomCipher` with its own live {@link RoomKeyring}, so an
	 * imported (or rotated) key takes effect on the next body without a
	 * reconnect.
	 */
	giftWraps?: {
		/** The injected transport — anything with the transport's generic
		 * `onGiftWrap(handler)` hook. */
		source: GiftWrapSource;
		/** Hex pubkeys whose key shares THIS client accepts (default-deny). */
		allowlist: string[];
		/**
		 * Per-room authority, on top of `allowlist`: which senders may set a
		 * room's key at all. A key is the room ADMIN's to give — an ordinary
		 * allowlisted peer must never be able to re-key a room it does not
		 * administer (a key arriving from anyone else would make every later
		 * body unreadable to the room's real members). Return false to refuse
		 * the share — claimed, never armed, never stored. When omitted, the
		 * flat allowlist governs every room.
		 */
		canReceive?: (share: { from: string; room: string }) => boolean;
		/** The room THIS client serves (its `h`) — sealing and opening for it
		 * is the client's own job, so the live keyring takes over the cipher
		 * only once it holds a key for this room. A share for ANY OTHER room
		 * is stored in the keyring without disturbing this client's sealing. */
		room?: string;
		/** This client's existing per-room keys, room id → hex/base64 — the
		 * seed the live keyring starts from. */
		seed?: Record<string, string>;
		/** Each room's retired (outgoing) keys, room id → keys — armed for
		 * decryption only, so a re-delivered share of a rotation's OLD key is
		 * recognized as retired and dropped, whichever order a replay picks. */
		retired?: Record<string, string[]>;
		/** Each room's last accepted share, room id → the share rumor's mint
		 * time (seconds). A share minted BEFORE the recorded one for its room
		 * is stale — replay order is not trusted — and is dropped. */
		sharedAt?: Record<string, number>;
		/** A share was decided on: accepted (`changed` = the room's seal key
		 * actually changed) or refused. The HOST persists; key material stays
		 * out of the callback unless the host asks for it. */
		onShare?: (decision: {
			accepted: boolean;
			changed: boolean;
			from: string;
			room: string;
			/** 64-hex — what was accepted (refusals carry no key). */
			key?: string;
			wrapId: string;
			/** The share rumor's mint time, when the transport carried it. */
			at?: number;
			reason?: string;
		}) => void | Promise<void>;
	};
}

/** A synchronous or asynchronous unsubscribe, as the transport's
 * `onGiftWrap` hook returns. */
export type Unsubscribe = () => void;

/** The transport-side hook a key-share-ingesting client needs: the host's
 * 1:1 transport (`NostrTransport`) implements it with `onGiftWrap`. Kept as a
 * structural interface — the Buzz client does not import the transport. */
export interface GiftWrapSource {
	onGiftWrap(
		handler: (unwrapped: UnwrappedRumor) => boolean | Promise<boolean>,
	): Unsubscribe | Promise<Unsubscribe>;
}

type SocketLike = {
	send(data: string): void;
	close(code?: number, reason?: string): void;
	onopen: ((event?: unknown) => void) | null;
	onmessage: ((event: { data: unknown }) => void) | null;
	onclose: ((event?: unknown) => void) | null;
	onerror: ((event?: unknown) => void) | null;
};

/** TLS trust material for a `wss://` relay. A string is PEM (or a filesystem
 * path is resolved by the caller); Buffers and arrays pass straight to `ws`. */
export type TlsCa = string | Buffer | (string | Buffer)[];

type IncomingFrame = unknown[];

/** Parse one relay→client frame. Returns null for anything that is not an array. */
function parseFrame(data: unknown): IncomingFrame | null {
	let text: string;
	if (typeof data === "string") {
		text = data;
	} else if (data instanceof Buffer || data instanceof Uint8Array) {
		text = Buffer.from(data as Uint8Array).toString("utf8");
	} else if (data instanceof ArrayBuffer) {
		text = Buffer.from(new Uint8Array(data)).toString("utf8");
	} else {
		return null;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return null;
	}
	return Array.isArray(parsed) ? (parsed as IncomingFrame) : null;
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
		p.then(
			(v) => {
				clearTimeout(timer);
				resolve(v);
			},
			(e) => {
				clearTimeout(timer);
				reject(e);
			},
		);
	});
}

/** Verified-event ids, remembered so a relay that re-delivers the same event
 * (EOSE history, then live, then after a reconnect) is checked once. A cached
 * id still has to match the event's own hash, which binds its content and
 * `created_at`: a relay that replays a real id with anything changed — its
 * signature riding along unchanged — is caught by the re-hash. Same pattern
 * as the relay pool's cache, bounded for a long-lived serve. */
const verifiedIds = new Set<string>();
const MAX_VERIFIED_IDS = 10_000;

/**
 * Full NIP-01 validation of an event claimed by a relay: well-formedness
 * (a malformed frame must be dropped, not crash the client), the id hash, and
 * the Schnorr signature. A relay — or anyone on a plain ws:// link behind it —
 * can deliver an event that claims any author; an unverified event must never
 * reach a consumer.
 */
function verifiedEvent(event: Event): boolean {
	try {
		if (verifiedIds.has(event.id)) {
			// The cache vouches for the SIGNATURE made over this id, not for
			// whatever content this frame carries: re-hash so a relay that takes
			// a real event's id+sig and mutates the content is still rejected.
			return getEventHash(event) === event.id;
		}
		if (!verifyEvent(event)) {
			return false;
		}
		verifiedIds.add(event.id);
		if (verifiedIds.size > MAX_VERIFIED_IDS) {
			const oldest = verifiedIds.values().next().value;
			if (oldest !== undefined) {
				verifiedIds.delete(oldest);
			}
		}
		return true;
	} catch {
		// Not an event at all (missing fields, wrong types): as good as forged.
		return false;
	}
}

interface ActiveSubscription {
	filter: Filter;
	handlers: SubscribeHandlers;
	/** Re-issued after the challenge is answered, when the first REQ was closed
	 * with `auth-required:` before the relay had seen our AUTH response. */
	awaitingAuth?: boolean;
}

/**
 * The connection to one Buzz relay. Not safe for concurrent `connect()` calls;
 * create one client per relay per process and reuse it (`agx serve` holds it
 * for the process lifetime, CLI one-shots connect and close).
 */
export class BuzzClient {
	readonly url: string;
	/** The room cipher, when this client was built with one. Read by the room
	 * layer (`room.ts`); see {@link BuzzClientOptions.roomCipher}. */
	/** The room's cipher, swappable live (see {@link setRoomCipher}). */
	roomCipher: RoomCipher | undefined;
	/** The signer's hex pubkey, when provided (see BuzzClientOptions.pubkey). */
	readonly pubkey: string | undefined;
	private readonly signer: AgxSigner;
	private readonly logger: AgxLogger | undefined;
	private readonly wsImpl: unknown;
	private readonly ca: TlsCa | undefined;
	private readonly reconnectEnabled: boolean;

	private socket: SocketLike | null = null;
	/** NIP-OA owner attestation (see BuzzClientOptions.ownerAttestation). */
	private ownerAttestation?: OwnerAttestation;
	/** The in-flight `connect()`, so concurrent callers await one dial. */
	private connectPromise: Promise<void> | null = null;
	/** Resolves the in-flight `connect()`. */
	private connectWaiter: { resolve: () => void; reject: (e: unknown) => void } | null = null;
	/** Set once the AUTH response has been sent for the current connection. */
	private authed = false;
	/** A challenge received but not yet answered (the signer is async). */
	private pendingChallenge: string | null = null;

	/** Pending publishes, by event id, waiting on the relay's OK. */
	private readonly pendingPublishes = new Map<
		string,
		{ resolve: (ok: RelayOk) => void; reject: (e: unknown) => void; timer: NodeJS.Timeout }
	>();
	private readonly subscriptions = new Map<string, ActiveSubscription>();
	private subCounter = 0;

	private closedByUser = false;
	private reconnectAttempts = 0;
	private reconnectTimer: NodeJS.Timeout | null = null;

	/** The live keyring behind gift-wrap ingestion (`giftWraps` option). */
	private keyring?: RoomKeyring;
	private giftWraps?: BuzzClientOptions["giftWraps"];
	private giftWrapUnsubscribe?: Unsubscribe | Promise<Unsubscribe>;
	/** Per room: the mint time of the newest share accepted for it — an older
	 * share arriving later (a replay re-covering a rotation) is stale and is
	 * dropped. Seeded from the host's persisted record, so the guard survives
	 * a restart; advanced on every accepted share. */
	private readonly sharedAt = new Map<string, number>();

	constructor(options: BuzzClientOptions) {
		this.url = options.url;
		if (options.giftWraps) {
			// Key-share ingestion owns the cipher: a live RoomKeyring seeded with
			// the host's per-room keys AND its retired ones, so an imported (or
			// rotated) key arms itself — set() retains the outgoing key for
			// decryption — every later body seals under the current key, and a
			// replayed OLD share is recognized as retired instead of re-arming.
			// The keyring takes over the cipher only when it can serve THIS
			// client's room: a share for another room is filed without stealing
			// the seal from a room the host armed by other means.
			this.keyring = roomKeyringFromEntries(options.giftWraps.seed ?? {}, options.giftWraps.retired);
			this.roomCipher =
				options.giftWraps.room === undefined || this.keyring.canDecrypt(options.giftWraps.room)
					? this.keyring.size > 0
						? this.keyring
						: options.roomCipher
					: options.roomCipher;
			for (const [h, at] of Object.entries(options.giftWraps.sharedAt ?? {})) {
				this.sharedAt.set(h, at);
			}
			this.giftWraps = options.giftWraps;
		} else {
			this.roomCipher = options.roomCipher;
		}
		this.pubkey = options.pubkey;
		this.ownerAttestation = options.ownerAttestation;
		this.signer = options.signer;
		this.logger = options.logger;
		this.wsImpl = options.wsImpl ?? WebSocket;
		this.ca = options.ca;
		this.reconnectEnabled = options.reconnect !== false;
		if (this.giftWraps) {
			// Registered for the lifetime of the client: the injected transport
			// reports every unrouted gift-wrap rumor; this client recognizes the
			// key shares among them and claims them (the transport neither
			// counts nor discards a claimed rumor).
			this.giftWrapUnsubscribe = this.giftWraps.source.onGiftWrap((unwrapped) =>
				this.onGiftWrapRumor(unwrapped),
			);
		}
	}

	/** One unrouted gift-wrap rumor from the injected transport. Returns true
	 * (claims the rumor) when it was a key share — decided or refused. */
	private async onGiftWrapRumor(unwrapped: UnwrappedRumor): Promise<boolean> {
		const share = openKeyShareRumor(unwrapped);
		if (!share || !this.giftWraps) {
			return false;
		}
		const { allowlist, onShare } = this.giftWraps;
		const refused = async (reason: string): Promise<void> => {
			// Claimed and refused: this wrap is ours to decide on, and the
			// decision is final — the host hears the refusal, never the key.
			await onShare?.({
				accepted: false,
				changed: false,
				from: share.from,
				room: share.room,
				wrapId: share.wrapId,
				reason,
			});
		};
		if (!allowlist.includes(share.from)) {
			await refused(
				`key share from a peer not on this client's allowlist (${share.from.slice(0, 8)}…) — dropped, never stored`,
			);
			return true;
		}
		// Room authority: a key is the room ADMIN's to give, not any allowed
		// peer's. An ordinary member who could re-key a room would make every
		// later body unreadable to its real members — the host says who may.
		if (this.giftWraps.canReceive && !this.giftWraps.canReceive({ from: share.from, room: share.room })) {
			await refused(
				`key share for room ${share.room.slice(0, 8)} from ${share.from.slice(0, 8)}… is not this room's recorded key admin — dropped, never stored`,
			);
			return true;
		}
		let key: Uint8Array;
		try {
			key = decodeRoomKey(share.key);
		} catch {
			await refused("the share did not carry a valid room key");
			return true;
		}
		// Replay order is not trusted: a share minted BEFORE the newest one
		// this room already accepted (in this run, or before a restart per the
		// host's record) is stale and must not re-arm over the current key.
		const at = share.at;
		if (at !== undefined) {
			const newest = this.sharedAt.get(share.room);
			if (newest !== undefined && at < newest) {
				await refused(
					`stale key share for room ${share.room.slice(0, 8)} (minted before the share already accepted) — dropped`,
				);
				return true;
			}
		}
		// A stale re-delivery — an old share arriving again AFTER a rotation
		// (nothing marks a live-claimed wrap seen across reconnects) — must
		// not re-arm the retired key over the current one. It is acknowledged
		// (claimed, already-armed) and dropped.
		if (this.keyring?.isRetired(share.room, key)) {
			if (at !== undefined) {
				this.sharedAt.set(share.room, Math.max(at, this.sharedAt.get(share.room) ?? 0));
			}
			await onShare?.({
				accepted: true,
				changed: false,
				from: share.from,
				room: share.room,
				key: share.key,
				wrapId: share.wrapId,
				at,
			});
			return true;
		}
		const changed = this.keyring?.set(share.room, key) ?? false;
		// The keyring takes over the cipher only when it can serve THIS
		// client's room: a share for another room is filed without stealing
		// the seal from a room the host armed by other means.
		if (this.keyring && (this.giftWraps.room === undefined || this.keyring.canDecrypt(this.giftWraps.room))) {
			this.roomCipher = this.keyring;
		}
		if (at !== undefined) {
			this.sharedAt.set(share.room, Math.max(at, this.sharedAt.get(share.room) ?? 0));
		}
		await onShare?.({
			accepted: true,
			changed,
			from: share.from,
			room: share.room,
			key: share.key,
			wrapId: share.wrapId,
			at,
		});
		return true;
	}

	/**
	 * Swap the room cipher on a LIVE client — how a key rotation or a freshly
	 * imported key share takes effect without reconnecting. The next body this
	 * client seals or opens uses the new cipher; nothing in flight changes.
	 * `undefined` disarms sealing (the room runs unsealed, warned at the room
	 * layer).
	 */
	setRoomCipher(cipher: RoomCipher | undefined): void {
		this.roomCipher = cipher;
	}

	/** Whether the current connection has answered the relay's challenge. */
	get isAuthenticated(): boolean {
		return this.authed;
	}

	/** Whether a socket is currently open (or being opened) and usable. */
	get isOpen(): boolean {
		return this.socket !== null;
	}

	// ------------------------------------------------------------- connect

	/** Open the socket, answer the relay's NIP-42 challenge, and resolve. A relay
	 * that does not challenge up front resolves after {@link AUTH_GRACE_MS}.
	 * Safe to call when already connected or while a connect is in flight. */
	connect(): Promise<void> {
		if (this.socket !== null) {
			return this.connectPromise ?? Promise.resolve();
		}
		this.closedByUser = false;
		this.connectPromise = withTimeout(
			new Promise<void>((resolve, reject) => {
				this.openSocket(resolve, reject);
			}),
			CONNECT_TIMEOUT_MS,
			"relay connect",
		).catch((error) => {
			// The dial failed (socket error, close before auth, or the timeout):
			// tear the half-open socket down so a later connect() dials afresh.
			// The stray onclose this fires is a no-op (the socket is already null).
			const socket = this.socket;
			this.socket = null;
			this.connectPromise = null;
			this.connectWaiter = null;
			socket?.close();
			throw error;
		});
		return this.connectPromise;
	}

	private openSocket(resolve: () => void, reject: (e: unknown) => void): void {
		let Impl: new (url: string) => SocketLike;
		try {
			Impl = this.wsImpl as new (url: string) => SocketLike;
		} catch {
			reject(new Error("invalid WebSocket implementation"));
			return;
		}
		let socket: SocketLike;
		try {
			socket = this.ca !== undefined
				? new (Impl as unknown as new (url: string, options: { ca: TlsCa }) => SocketLike)(this.url, { ca: this.ca })
				: new Impl(this.url);
		} catch (error) {
			reject(error instanceof Error ? error : new Error(String(error)));
			return;
		}
		this.socket = socket;
		this.authed = false;
		this.pendingChallenge = null;
		this.connectWaiter = { resolve, reject };

		let settled = false;
		const settleOpen = () => {
			if (settled || this.connectWaiter === null) {
				return;
			}
			settled = true;
			const waiter = this.connectWaiter;
			this.connectWaiter = null;
			waiter.resolve();
		};
		const settleError = (message: string) => {
			if (settled) {
				return;
			}
			settled = true;
			const waiter = this.connectWaiter;
			this.connectWaiter = null;
			waiter?.reject(new Error(message));
		};

		// A relay that does not challenge up front: stop waiting after the grace
		// period so callers can publish (and get `auth-required:` back if the
		// relay does require auth, which triggers the challenge round-trip).
		const grace = setTimeout(() => {
			if (!this.authed) {
				settleOpen();
			}
		}, AUTH_GRACE_MS);

		socket.onopen = () => {
			this.logger?.debug?.("buzz: socket open", { relay: this.url });
			// Nothing to do here: settleOpen happens when the challenge is
			// answered, or the grace timer fires.
		};
		socket.onmessage = (event) => {
			const frame = parseFrame(event.data);
			if (!frame) {
				return;
			}
			const type = frame[0];
			if (type === "AUTH") {
				// ["AUTH", <challenge-string>]
				clearTimeout(grace);
				void this.answerChallenge(typeof frame[1] === "string" ? frame[1] : String(frame[1] ?? ""))
					.then(() => settleOpen())
					.catch((error) => settleError(`NIP-42 auth failed: ${error instanceof Error ? error.message : String(error)}`));
				return;
			}
			if (type === "OK") {
				this.handleOk(frame);
				return;
			}
			if (type === "EVENT") {
				// ["EVENT", <subId>, <event>]
				const sub = this.subscriptions.get(typeof frame[1] === "string" ? frame[1] : "");
				const candidate = frame[2];
				if (sub && candidate && typeof candidate === "object") {
					const event = candidate as Event;
					// The relay (or anyone on a plain ws:// link between it and us)
					// can put any event on a subscription — including one that
					// claims a forged author. Nothing from here reaches a handler
					// without its signature and id checking out, whatever rule the
					// consumer applies to WHO it reacts to.
					if (!verifiedEvent(event)) {
						this.logger?.warn?.("buzz: dropped an event that failed signature verification", {
							relay: this.url,
							id: typeof (event as { id?: unknown }).id === "string" ? (event as { id: string }).id : undefined,
							kind: typeof (event as { kind?: unknown }).kind === "number" ? (event as { kind: number }).kind : undefined,
						});
						return;
					}
					void sub.handlers.onevent(event);
				}
				return;
			}
			if (type === "EOSE") {
				const sub = this.subscriptions.get(typeof frame[1] === "string" ? frame[1] : "");
				if (sub) {
					sub.handlers.oneose?.();
				}
				return;
			}
			if (type === "CLOSED") {
				const subId = typeof frame[1] === "string" ? frame[1] : "";
				const reason = typeof frame[2] === "string" ? frame[2] : "";
				const sub = this.subscriptions.get(subId);
				if (sub) {
					if (reason.startsWith("auth-required:") && this.authed) {
						// The relay closed the REQ before it had processed our AUTH
						// response. Ask again, once, now that it is answered.
						sub.awaitingAuth = true;
						this.send(["REQ", subId, sub.filter]);
						return;
					}
					sub.handlers.onclosed?.(reason);
				}
				return;
			}
			if (type === "NOTICE") {
				this.logger?.warn?.("buzz: relay notice", { relay: this.url, notice: String(frame[1] ?? "") });
			}
		};
		socket.onerror = () => {
			clearTimeout(grace);
			settleError(`could not connect to ${this.url}`);
		};
		socket.onclose = () => {
			clearTimeout(grace);
			settleError(`connection to ${this.url} closed before auth completed`);
			this.handleSocketClosed();
		};

		if (typeof grace === "object" && typeof grace.unref === "function") {
			grace.unref();
		}
	}

	// ---------------------------------------------------------------- auth

	private async answerChallenge(challenge: string): Promise<void> {
		const template: EventTemplate = {
			kind: AUTH_KIND,
			created_at: Math.floor(Date.now() / 1000),
			tags: [
				["relay", this.url],
				["challenge", challenge],
				// NIP-OA owner attestation, when minted: the relay's membership
				// gate can admit this agent through its owner's membership.
				...(this.ownerAttestation ? [attestationAuthTag(this.ownerAttestation)] : []),
			],
			content: "",
		};
		const signed = await this.signer.signEvent(template);
		if (!verifyEvent(signed)) {
			throw new Error("signer returned an invalid AUTH event");
		}
		this.send(["AUTH", signed]);
		this.authed = true;
		// Subscriptions issued before the challenge was answered are re-issued
		// now; the relay has the AUTH response and will accept the REQs.
		for (const [id, sub] of this.subscriptions) {
			if (sub.awaitingAuth) {
				sub.awaitingAuth = false;
				this.send(["REQ", id, sub.filter]);
			}
		}
	}

	// ------------------------------------------------------------- publish

	/**
	 * Sign `template` with the client's signer, send it, and resolve with the
	 * relay's OK reply (which carries the relay's message and extra tags — the
	 * kind:9000 members report arrives this way). Rejects on `OK false`, a
	 * timeout, or a socket that dies with the publish pending.
	 */
	async publish(template: EventTemplate): Promise<RelayOk> {
		const signed = await this.signer.signEvent(template);
		return withTimeout(
			new Promise<RelayOk>((resolve, reject) => {
				const timer = setTimeout(() => {
					this.pendingPublishes.delete(signed.id);
					reject(new Error(`relay publish timed out after ${OP_TIMEOUT_MS}ms`));
				}, OP_TIMEOUT_MS);
				timer.unref?.();
				this.pendingPublishes.set(signed.id, { resolve, reject, timer });
				if (!this.send(["EVENT", signed])) {
					clearTimeout(timer);
					this.pendingPublishes.delete(signed.id);
					reject(new Error(`not connected to ${this.url}`));
				}
			}),
			OP_TIMEOUT_MS + CONNECT_TIMEOUT_MS,
			"relay publish",
		);
	}

	private handleOk(frame: IncomingFrame): void {
		const eventId = typeof frame[1] === "string" ? frame[1] : "";
		const pending = this.pendingPublishes.get(eventId);
		if (!pending) {
			return;
		}
		this.pendingPublishes.delete(eventId);
		clearTimeout(pending.timer);
		const ok = typeof frame[2] === "boolean" ? frame[2] : false;
		const message = typeof frame[3] === "string" ? frame[3] : "";
		const tags = frame.slice(4).filter((t): t is string[] => Array.isArray(t));
		pending.resolve({ eventId, ok, message, tags });
	}

	// ---------------------------------------------------------- subscribe

	/**
	 * Subscribe with a REQ filter (for rooms: `{"kinds": [9], "#h": [id]}`) and
	 * keep it open for live events. The subscription survives a reconnect — it
	 * is re-issued when the new socket is up.
	 */
	subscribe(filter: Filter, handlers: SubscribeHandlers): Subscription {
		const id = `buzz-${++this.subCounter}-${Math.random().toString(36).slice(2, 8)}`;
		this.subscriptions.set(id, { filter, handlers });
		this.send(["REQ", id, filter]);
		return {
			id,
			close: () => {
				this.subscriptions.delete(id);
				this.send(["CLOSE", id]);
			},
		};
	}

	/**
	 * One REQ→EOSE round: collect the stored events matching `filter`, then
	 * close the subscription. For reading a room's history or its members.
	 */
	async query(filter: Filter, timeoutMs = OP_TIMEOUT_MS): Promise<Event[]> {
		const events: Event[] = [];
		return withTimeout(
			new Promise<Event[]>((resolve, reject) => {
				const sub = this.subscribe(filter, {
					onevent: (event) => {
						events.push(event);
					},
					oneose: () => {
						resolve(events);
						// `subscribe`'s close is a no-op after an unsubscribe; call it
						// to forget the sub and CLOSE it relay-side.
						sub.close();
					},
					onclosed: (reason) => reject(new Error(`relay closed the subscription: ${reason}`)),
				});
			}),
			timeoutMs,
			"relay query",
		).catch((error) => {
			throw error;
		});
	}

	// -------------------------------------------------------------- socket

	private send(frame: IncomingFrame): boolean {
		const socket = this.socket;
		if (!socket) {
			return false;
		}
		try {
			socket.send(JSON.stringify(frame));
			return true;
		} catch (error) {
			this.logger?.warn?.("buzz: send failed", { relay: this.url, error: error instanceof Error ? error.message : String(error) });
			return false;
		}
	}

	private handleSocketClosed(): void {
		const socket = this.socket;
		this.socket = null;
		this.authed = false;
		this.connectPromise = null;
		// Every pending publish fails: the relay never answered, so the caller
		// must decide whether to retry (a CLI one-shot reports the failure).
		for (const [, pending] of this.pendingPublishes) {
			clearTimeout(pending.timer);
			pending.reject(new Error(`connection to ${this.url} closed with the publish pending`));
		}
		this.pendingPublishes.clear();
		// `socket === null` means a duplicate close event or a dial that failed
		// before its socket was torn down — the reconnect timer (if any) already
		// runs, so scheduling again here would double-dial.
		if (this.closedByUser || !this.reconnectEnabled || socket === null) {
			return;
		}
		this.scheduleReconnect();
	}

	private scheduleReconnect(): void {
		if (this.reconnectTimer !== null) {
			return;
		}
		// Reconnect with bounded backoff; re-issue every subscription after the
		// challenge is answered again.
		const delay = Math.min(RECONNECT_BASE_DELAY_MS * 2 ** this.reconnectAttempts, RECONNECT_MAX_DELAY_MS);
		this.reconnectAttempts += 1;
		this.reconnectTimer = setTimeout(() => {
			this.reconnectTimer = null;
			if (this.closedByUser || this.socket !== null) {
				return;
			}
			this.logger?.info?.("buzz: reconnecting", { relay: this.url, attempt: this.reconnectAttempts });
			this.connect()
				.then(() => {
					this.reconnectAttempts = 0;
					for (const [id, sub] of this.subscriptions) {
						sub.awaitingAuth = false;
						this.send(["REQ", id, sub.filter]);
					}
				})
				.catch((error) => {
					this.logger?.warn?.("buzz: reconnect failed", {
						relay: this.url,
						error: error instanceof Error ? error.message : String(error),
					});
					this.scheduleReconnect();
				});
		}, delay);
		this.reconnectTimer?.unref?.();
	}

	/** Close the socket and stop reconnecting. Subscriptions are forgotten. */
	close(): void {
		this.closedByUser = true;
		const unsubscribe = this.giftWrapUnsubscribe;
		this.giftWrapUnsubscribe = undefined;
		if (typeof unsubscribe === "function") {
			unsubscribe();
		} else {
			void unsubscribe?.then((off) => off()).catch(() => undefined);
		}
		if (this.reconnectTimer) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = null;
		}
		for (const id of [...this.subscriptions.keys()]) {
			this.send(["CLOSE", id]);
		}
		this.subscriptions.clear();
		const waiter = this.connectWaiter;
		this.connectWaiter = null;
		this.connectPromise = null;
		waiter?.reject(new Error("client closed while connecting"));
		const socket = this.socket;
		this.socket = null;
		this.authed = false;
		socket?.close();
	}
}
