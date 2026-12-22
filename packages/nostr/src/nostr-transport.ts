import { GIFT_WRAP_KIND } from "./kinds";
import {
	type AgxIncomingMessage,
	type AgxIncomingReceipt,
	type AgxLogger,
	type AgxPollResult,
	type AgxPublishRefusalCode,
	type AgxResolvedPeer,
	type AgxTransport,
	type AgxTransportListenerOptions,
	type ExchangeEvidence,
	type Unsubscribe,
	exchangeEvidenceProblem,
	MAX_BODY,
	MAX_EVIDENCE_FIELDS,
	MAX_EVIDENCE_RECORDS,
	MAX_EVIDENCE_VALUE,
	type ReceiptStatus,
} from "@nostr-agx/core";
import type { Event } from "nostr-tools";
import { normalizePubkey } from "./address";
import {
	buildCardWithWarnings,
	type ResolvedPeerRelays,
	resolveNip05,
	resolvePeerCardWithStatus,
	resolvePeerRelaysWithPins,
	signCardEvent,
	signRelayListEvent,
} from "./discovery";
import {
	AgxNoCommonEncryptionError,
	chooseEncryption,
	hasCommonEncryption,
	SUPPORTED_ENCRYPTION,
} from "./encryption";
import type { AgentCardExtension, AgentSkill } from "./typed-card";
import {
	AgxPayloadTooLargeError,
	exchangeMessagePlaintextBytes,
	INTEROP_MAX_EVENT_BYTES,
	INTEROP_MAX_PLAINTEXT_BYTES,
	isIgnorableReceiptRumor,
	openMessageRumor,
	openReceiptRumor,
	signMessageEvent,
	signReceiptEvent,
	worstCaseEventBytes,
} from "./events";
import {
	eventExpiration,
	MAX_WRAP_BACKDATE_SEC,
	type UnwrappedRumor,
	unwrapRumor,
} from "./giftwrap";
import {
	listenEvents,
	pollInbox,
	publishToRelays,
	type RelayFailureKind,
	type RelayWebSocketSelector,
} from "./relay-pool";
import {
	createProxyWebSocket,
	type DnsLookup,
	isBorrowedRelayProxy,
	type RelayProxyHandle,
	type RelayProxyInput,
	RelayProxyError,
	resolveRelayProxy,
} from "./relay-proxy";
import {
	type AgxSigner,
	type AgxSignerUnavailableError,
	isSignerUnavailable,
} from "./signer";
import type { WebSocketImpl } from "./ws";
import type { Subscription } from "nostr-tools/relay";

export interface NostrTransportConfig {
	/** Signs, encrypts and decrypts for this agent. Use `localSigner(secretKey)`
	 * when the host holds the key; any NIP-07/NIP-46-shaped signer works too. */
	signer: AgxSigner;
	/** Relays this agent publishes to / reads from. */
	relays: string[];
	/** WebSocket implementation (Node: `ws`; browser/edge: omit to use the global). */
	ws?: WebSocketImpl;
	/** Optional logger (default no-op). */
	logger?: AgxLogger;
	/**
	 * Route relay WebSockets through a SOCKS5 proxy: a URL, a started handle
	 * (whose `stop()` this transport will call), or a lazy resolver.
	 *
	 * Opt-in and transport-only — the exchange stays plain Nostr. A bare URL is
	 * borrowed (the transport leaves it running); a handle is owned (the
	 * transport stops it). A provider that starts a local proxy can return a
	 * ready-made lazy resolver.
	 */
	relayProxy?: RelayProxyInput;
}

function nowSec(): number {
	return Math.floor(Date.now() / 1000);
}

/** TTL for the per-transport peer-discovery caches. A NIP-65 relay list and an
 * Agent Card are replaceable events that change rarely, but `publishMessage`
 * resolves the recipient's relays on EVERY send — one fresh WebSocket dial per
 * configured relay (plus a DNS lookup per candidate). A short TTL collapses the
 * repeated resolutions within a poll batch (many messages/receipts to the same
 * peer) into one, without risking a long-stale routing table. */
const PEER_CACHE_TTL_MS = 10 * 60 * 1000;

interface CacheEntry<T> {
	value: T;
	expires: number;
}

/** Module-scoped so it survives a fresh `NostrTransport` per tick
 * (ingest.ts's `pollOneTeam`). Keyed on transport identity + relay set, not
 * just peer pubkey — different teams query different relays, so pubkey-only
 * keying would leak one team's resolution to another. */
const peerRelayCache = new Map<string, CacheEntry<ResolvedPeerRelays>>();

/** Fail-closed lookup for peer relays. The addresses come from the public-DNS
 * SSRF check in discovery; anything not vetted is rejected rather than handed
 * to the proxy's resolver. */
function pinnedLookup(pins: Map<string, string[]>): DnsLookup {
	return (hostname, _options, callback) => {
		const addresses = pins.get(hostname.toLowerCase());
		const address = addresses?.[0];
		if (!address) {
			callback(new Error(`No vetted address for peer relay host ${hostname}`));
			return;
		}
		callback(null, address, address.includes(":") ? 6 : 4);
	};
}

/** Sweeps expired entries on write; nothing else bounds this map's size. */
function evictExpired(cache: Map<string, CacheEntry<unknown>>): void {
	const now = Date.now();
	for (const [key, entry] of cache) {
		if (entry.expires <= now) {
			cache.delete(key);
		}
	}
}

/** Same reason and same key as {@link peerRelayCache}: a host that builds a new
 * transport per send or per tick would otherwise look a peer's card up again on
 * every one of them. */
const peerCardCache = new Map<string, CacheEntry<AgxResolvedPeer["card"]>>();

/** Test-only: clears the module-scoped caches between test cases. */
export function __resetPeerRelayCacheForTests(): void {
	peerRelayCache.clear();
	peerCardCache.clear();
}

/** Test-only: how many peer cards are cached right now. */
export function __peerCardCacheSizeForTests(): number {
	return peerCardCache.size;
}

/**
 * The Nostr binding of {@link AgxTransport}. Maps AGX messages and receipts onto
 * NIP-59 gift wraps (NIP-44 twice, NIP-40 expiry, NIP-13 proof-of-work) and
 * discovery onto signed, public events, over a relay pool with NIP-65 routing
 * and NIP-42 auth. Connections are short-lived (poll/publish),
 * fitting serverless + tick models.
 */
export class NostrTransport implements AgxTransport {
	/** Wraps are backdated up to this far (NIP-59), so an inbox poll has to
	 * reach this far behind its cursor. `AgxClient` widens `since` by it. */
	readonly pollLookbackSec = MAX_WRAP_BACKDATE_SEC;
	private readonly signer: AgxSigner;
	private readonly publicKey: string;
	private readonly relays: string[];
	private readonly logger?: AgxLogger;
	private readonly ws?: WebSocketImpl | undefined;
	/** Same proxy, but with local-DNS SOCKS semantics and a vetted-address
	 * lookup. Used only for peer-advertised relays. */
	private readonly pinnedWs?: WebSocketImpl;
	/** hostname → public addresses vetted by the peer-relay SSRF guard. This is
	 * the SAME map the pinned lookup in `create()` closes over — `recordPeerPins`
	 * writes it and the lookup reads it at dial time, so the constructor must
	 * keep the map itself, never copy it. */
	private readonly peerDnsPins: Map<string, string[]>;
	/** The proxy this transport dials through, when one is configured. */
	private relayProxy?: RelayProxyHandle;
	/** Set once `stop()` has released the proxy, so a restart fails clearly. */
	private proxyReleased = false;
	private onMessageHandlers = new Set<(msg: AgxIncomingMessage) => void | Promise<void>>();
	private onReceiptHandlers = new Set<(receipt: AgxIncomingReceipt) => void | Promise<void>>();
	/**
	 * Host-level gift-wrap rumors (rumors that open for us but do not route as
	 * a message or receipt). The transport is agnostic of what they mean — the
	 * handler decides and may claim them.
	 */
	private onGiftWrapHandlers = new Set<(unwrapped: UnwrappedRumor) => boolean | Promise<boolean>>();
	private messageListenerOptions = new Map<
		(msg: AgxIncomingMessage) => void | Promise<void>,
		AgxTransportListenerOptions | undefined
	>();
	private receiptListenerOptions = new Map<
		(receipt: AgxIncomingReceipt) => void | Promise<void>,
		AgxTransportListenerOptions | undefined
	>();
	private subscriptions: Subscription[] = [];
	private started = false;
	private startPromise?: Promise<void>;

	/** Resolves the signer's public key once, up front, so `whoami()` stays
	 * synchronous (the `AgxTransport` contract) even for a remote signer. */
	static async create(config: NostrTransportConfig): Promise<NostrTransport> {
		const publicKey = await config.signer.getPublicKey();
		let proxy: RelayProxyHandle | undefined;
		try {
			proxy = await resolveRelayProxy(config.relayProxy);
			const ws = proxy
				? await createProxyWebSocket(proxy.url, config.ws)
				: config.ws;
			// The pinned lookup below closes over THIS map, and the constructor
			// keeps it as `this.peerDnsPins` — not a copy of it. `recordPeerPins`
			// fills it as peer relays are vetted, and the lookup must read those
			// entries at dial time. Binding the lookup to a throwaway local map
			// instead made every pinned lookup fail with "No vetted address", so
			// a proxied transport could not reach ANY relay a peer advertised.
			const peerDnsPins = new Map<string, string[]>();
			const pinnedWs = proxy
				? await createProxyWebSocket(proxy.url, config.ws, {
						dns: "pinned",
						lookup: pinnedLookup(peerDnsPins),
					})
				: undefined;
			return new NostrTransport(
				config,
				publicKey,
				ws,
				proxy,
				pinnedWs,
				peerDnsPins,
			);
		} catch (error) {
			await proxy?.stop().catch(() => undefined);
			throw error;
		}
	}

	private constructor(
		config: NostrTransportConfig,
		publicKey: string,
		ws: WebSocketImpl | undefined,
		proxy: RelayProxyHandle | undefined,
		pinnedWs: WebSocketImpl | undefined,
		peerDnsPins: Map<string, string[]>,
	) {
		this.signer = config.signer;
		this.publicKey = publicKey;
		this.relays = config.relays;
		this.logger = config.logger;
		this.ws = ws;
		this.pinnedWs = pinnedWs;
		// Shared, not copied: the pinned lookup closes over this exact map, so
		// entries `recordPeerPins` adds later have to be visible to it.
		this.peerDnsPins = peerDnsPins;
		this.relayProxy = proxy;
	}

	/** The SOCKS5 URL in use, if any. Useful for logs and diagnostics. */
	get relayProxyUrl(): string | undefined {
		return this.relayProxy?.url;
	}

	/** The WebSocket implementation this transport dials through — the
	 * proxy-wrapped one when a relay proxy is configured. Hosts making DIRECT
	 * discovery calls outside the transport (the gateway's agent-card lookups)
	 * must pass this, not the bare class they injected: a raw `ws` subclass
	 * receives no SOCKS agent, so with Tailscale on those lookups dial the
	 * relay directly and fail on names only the proxy's DNS can resolve. */
	get webSocket(): WebSocketImpl | undefined {
		return this.ws;
	}

	whoami(): string {
		return this.publicKey;
	}

	/** Relays sorted so `[a,b]` and `[b,a]` share a cache entry. Keys both the
	 * peer relay list and the peer card. */
	private peerRelayCacheKey(pubkey: string): string {
		return `${this.publicKey}|${[...this.relays].sort().join(",")}|${pubkey}`;
	}

	/** Resolve a peer's NIP-65 relays, memoized for {@link PEER_CACHE_TTL_MS}.
	 * Best-effort: a resolution failure caches an empty list so a peer with no (or
	 * an unreachable) relay list isn't re-dialed on every send within the TTL.
	 * The vetted addresses are also recorded for the pinned-DNS proxy. */
	private async cachedPeerRelays(
		pubkey: string,
	): Promise<ResolvedPeerRelays> {
		const key = this.peerRelayCacheKey(pubkey);
		const hit = peerRelayCache.get(key);
		if (hit && hit.expires > Date.now()) {
			this.recordPeerPins(hit.value.pins);
			return hit.value;
		}
		const empty: ResolvedPeerRelays = {
			relays: [],
			pins: new Map<string, string[]>(),
		};
		const resolved = await resolvePeerRelaysWithPins(
			pubkey,
			this.relays,
			this.signer,
			this.ws,
		).catch(() => empty);
		this.recordPeerPins(resolved.pins);
		evictExpired(peerRelayCache);
		peerRelayCache.set(key, {
			value: resolved,
			expires: Date.now() + PEER_CACHE_TTL_MS,
		});
		return resolved;
	}

	private recordPeerPins(pins: Map<string, string[]>): void {
		for (const [host, addresses] of pins) {
			this.peerDnsPins.set(host, addresses);
		}
	}

	/** Peer relays (whose hostnames were vetted locally) must not be handed to a
	 * remote-DNS proxy for a second resolution. */
	private webSocketForRelay(url: string): WebSocketImpl | undefined {
		try {
			const host = new URL(url).hostname.toLowerCase();
			return this.peerDnsPins.has(host) ? this.pinnedWs : undefined;
		} catch {
			return undefined;
		}
	}

	/** Resolve a peer's Agent Card, memoized for {@link PEER_CACHE_TTL_MS}. The
	 * cache is module-scoped and keyed like {@link peerRelayCache}, so it survives
	 * a fresh transport and is not shared between identities or relay sets.
	 *
	 * Our own card is never cached: it can be replaced behind this process's
	 * back (a lookup under way while we publish, or another process advertising),
	 * so a stored copy can be wrong at once. Reading it is rare and never on the
	 * send path, so it is looked up every time. */
	private async cachedPeerCard(
		pubkey: string,
	): Promise<AgxResolvedPeer["card"]> {
		if (pubkey === this.publicKey) {
			const own = await resolvePeerCardWithStatus(
				pubkey,
				this.relays,
				this.signer,
				this.ws,
			).catch(() => null);
			return own?.card ?? null;
		}
		const key = this.peerRelayCacheKey(pubkey);
		const hit = peerCardCache.get(key);
		if (hit && hit.expires > Date.now()) {
			return hit.value;
		}
		const status = await resolvePeerCardWithStatus(
			pubkey,
			this.relays,
			this.signer,
			this.ws,
		).catch(() => null);
		const card = status?.card ?? null;
		// Remember an answer, not a failure: when no relay could be read (or the
		// lookup threw) nothing was learned about the peer, and caching "no card"
		// would hold it to the legacy scheme for the whole window. This send still
		// reads it as legacy, as it always has; the next one asks again.
		// Nor a card that would be refused: the refusal tells the user to ask the
		// peer to list a scheme we send, so the next send must see it when they
		// do. Each send to such a peer looks it up again, and publishes nothing.
		if (
			(card !== null || status?.reachable === true) &&
			hasCommonEncryption(card?.encryption, SUPPORTED_ENCRYPTION)
		) {
			evictExpired(peerCardCache);
			peerCardCache.set(key, {
				value: card,
				expires: Date.now() + PEER_CACHE_TTL_MS,
			});
		}
		return card;
	}

	/** Canonicalize `npub…` / hex to lowercase hex; unparseable ids pass through so
	 * the caller (not this hook) decides how to handle them. */
	normalizeIdentity(id: string): string {
		return normalizePubkey(id) ?? id;
	}

	async publishMessage(
		to: string,
		message: {
			text: string;
			subject?: string | null;
			contextId?: string | null;
			contentType?: string;
			autoDepth?: number;
			evidence?: ExchangeEvidence;
		},
	): Promise<{
		ok: boolean;
		eventId: string;
		contextId: string;
		accepted: number;
		total: number;
		errors: string[];
		/** Why nothing was sent, when it can be named in a form a caller can act on
		 * (see {@link AgxPublishRefusalCode}). Absent otherwise. */
		code?: AgxPublishRefusalCode;
		/** Which relays did not take it, why, and WHICH KIND of failure it was —
		 * index-preserved, unlike a flat error list, because "which relay, and
		 * did it answer" is the whole question here.
		 *
		 * `kind` is NON-optional on this concrete type (the interface's is
		 * optional, for bindings that cannot classify): `publishToRelays` always
		 * classifies, and callers such as `egress.ts` branch on it to avoid
		 * reporting an unreachable relay as having refused. Widening the
		 * interface alone left this annotation narrow, `implements AgxTransport`
		 * still satisfied, and every caller reading the old shape — which is how
		 * that reached a red build rather than a red editor. */
		rejected: { relay: string; error: string; kind: RelayFailureKind }[];
		/** Whether at least one relay the RECIPIENT advertises accepted the event.
		 * `undefined` when they advertise none we could resolve — unknown, which
		 * is not the same as false. This is the field that answers "will they
		 * actually see it", as opposed to "did anything store it". */
		deliveredToPeer?: boolean;
	}> {
		const recipient = normalizePubkey(to);
		if (!recipient) {
			throw new Error(`Invalid recipient identity: "${to}"`);
		}
		// Refuse UNDELIVERABLE before refusing UNENCRYPTABLE. signMessageEvent
		// guards NIP-44's 65535-byte plaintext, which is a much weaker bound than
		// what a peer's relay will store — so a body between the two encrypted
		// fine, published fine to OUR relay, and was rejected by the recipient's.
		// AgxClient.fitsWire consults canCarry, but direct transport callers
		// (`agx send` in @nostr-agx/cli) bypass the core entirely, so the
		// check belongs here as well.
		// Measured with the ACTUAL contentType and subject rather than
		// canCarry's placeholders, because signMessageEvent below signs the real
		// values. canCarry takes only `text` (that is all the AgxTransport
		// interface gives it) and substitutes a default contentType
		// and a 200-BYTE subject placeholder — while a real subject is 200
		// CHARACTERS, up to ~1200 bytes once UTF-8-encoded and JSON-escaped.
		//
		// That gap is ~400 bytes, which would not matter except that the ceiling
		// sits exactly on a NIP-44 chunk boundary: a 28,672-byte rumor wraps to
		// ~55,200 bytes and one a byte larger pads both layers up a step, to
		// ~66,100 — over. So a body near the limit with a CJK subject passed the
		// check, got signed, got published, and was refused by every
		// default-configured peer relay. (Found at the single-layer ceiling of
		// the time; the same arithmetic holds now: a 27,400-char body measures a
		// 28,601-byte rumor through canCarry and 29,001 as actually signed.)
		//
		// `autoDepth` is NOT measured on either path, and that is safe rather
		// than overlooked: it adds at most ~16 bytes, while this measurement
		// substitutes 200-character placeholders for messageId/contextId against
		// a real `randomId()` of 32 — ~168 bytes of slack in the other
		// direction. Stated because the next reader would otherwise either trust
		// a claim the code does not make, or re-derive the slack from scratch.
		// `evidence` IS measured: it can run to many kilobytes, more than the
		// whole budget at its caps.

		// CHARACTERS FIRST, and the ordering is the whole point. Every byte
		// measurement below runs through `buildExchangePayload`, which used to
		// `.slice(0, MAX_BODY)` — so an over-long body was measured AFTER being
		// shortened, sailed through the byte check, and went out with its tail
		// missing under a reported `ok: true`. `AgxClient.fitsWire` already tested
		// characters before bytes for exactly this reason; the transport did not,
		// and `agx send` calls the transport directly.
		//
		// `buildExchangePayload` now throws instead of truncating, so without this
		// the same body would surface as an unhandled AgxBodyTooLongError from
		// inside a measurement call. Check here and report it properly.
		if (message.text.length > MAX_BODY) {
			const msg =
				`Message body is too long (${message.text.length} characters; limit ${MAX_BODY}). ` +
				"Shorten it and resend — anything longer cannot be sent whole.";
			this.logger?.warn?.("AGX: message body over the character cap", {
				chars: message.text.length,
				limit: MAX_BODY,
			});
			return {
				ok: false,
				eventId: "",
				contextId: message.contextId ?? "",
				accepted: 0,
				total: 0,
				errors: [msg],
				rejected: [],
			};
		}
		// Before measuring, for the same reason as the character check: the
		// measurement builds the payload, and the builder throws on evidence a
		// receiver would drop.
		const evidenceProblem = exchangeEvidenceProblem(message.evidence);
		if (evidenceProblem) {
			const msg =
				`Message evidence is invalid (${evidenceProblem}). ` +
				`It allows ${MAX_EVIDENCE_RECORDS} records of 1 to ${MAX_EVIDENCE_FIELDS} fields, ` +
				`values up to ${MAX_EVIDENCE_VALUE} characters and an ISO 8601 observedAt.`;
			this.logger?.warn?.("AGX: message evidence is invalid", {
				problem: evidenceProblem,
			});
			return {
				ok: false,
				eventId: "",
				contextId: message.contextId ?? "",
				accepted: 0,
				total: 0,
				errors: [msg],
				rejected: [],
			};
		}
		const plaintextBytes = exchangeMessagePlaintextBytes(message.text, {
			contentType: message.contentType,
			subject: message.subject ?? null,
			evidence: message.evidence,
		});
		if (worstCaseEventBytes(plaintextBytes) > INTEROP_MAX_EVENT_BYTES) {
			// The SAME measurement the guard rejected on, so the explanation and
			// the decision cannot disagree.
			const bytes = plaintextBytes;
			// What the evidence costs, so the target below is a target for the
			// TEXT: scaling the whole size by the text's length would ask for a
			// cut the evidence alone can make impossible.
			const evidenceBytes = message.evidence
				? bytes -
					exchangeMessagePlaintextBytes(message.text, {
						contentType: message.contentType,
						subject: message.subject ?? null,
					})
				: 0;
			// NAME A CHARACTER TARGET, because bytes are not actionable by the
			// caller. `MAX_BODY` is advertised verbatim in the tool schema the
			// model reads (intrinsic-skills/skills/external-messaging.ts), but
			// it is only reachable for pure ASCII: a 27,400-character body
			// serializes to a ~28,600-byte rumor against a 28,672 ceiling — about
			// 70 bytes of headroom, so a couple of dozen newlines or quotes are
			// enough to fail. Each of those escapes TWICE (payload, then rumor),
			// so an all-escaped body fits about a quarter of the advertised
			// number. Told only "29,240 bytes; limit 28,672", a model cannot work
			// out how much to cut. Serialization is near-linear in the escape ratio, so scaling
			// the length by how far over we are gives a usable target.
			const suggestedChars = Math.floor(
				message.text.length *
					((INTEROP_MAX_PLAINTEXT_BYTES - evidenceBytes) /
						(bytes - evidenceBytes)),
			);
			let advice = `Shorten the body to roughly ${suggestedChars} characters or fewer`;
			if (evidenceBytes > 0) {
				advice =
					suggestedChars > 0
						? `${advice}, or cite fewer evidence records (they take ${evidenceBytes} bytes)`
						: `The evidence alone takes ${evidenceBytes} bytes of the ${INTEROP_MAX_PLAINTEXT_BYTES}-byte budget: cite fewer evidence records or fields`;
			}
			const msg =
				`Message is too large to be deliverable: it serializes to ${bytes} bytes, ` +
				`producing a ~${worstCaseEventBytes(bytes)}-byte event, over the ` +
				`${INTEROP_MAX_EVENT_BYTES}-byte limit a default-configured relay accepts. ` +
				`${advice} — a relay that rejects it will not tell the sender.`;
			this.logger?.warn?.("AGX: message too large to be deliverable", {
				bytes,
				evidenceBytes,
				limit: INTEROP_MAX_EVENT_BYTES,
			});
			return {
				ok: false,
				eventId: "",
				contextId: message.contextId ?? "",
				accepted: 0,
				total: 0,
				errors: [msg],
				rejected: [],
			};
		}
		// The message's time is the time of the CALL. Read it here, before the
		// first await: the lookup below can take seconds, and a caller's clock (the
		// trigger tests backdate a message by mocking `Date.now` around the call)
		// is only read synchronously.
		const sentAt = nowSec();
		// The peer's relay list is needed after signing, and does not depend on
		// anything here, so ask for it now, beside the card: a cold send waits for
		// the slower of the two lookups, not their sum. Nothing awaits it yet, so a
		// failure is only collected below (and `cachedPeerRelays` never rejects
		// for a failed resolution anyway).
		const peerRelaysLookup = this.cachedPeerRelays(recipient);
		peerRelaysLookup.catch(() => undefined);
		// NOS-30: choose the scheme from the peer's Agent Card before the message
		// is signed or encrypted. The card comes through a 10-minute cache that
		// outlives the transport (the same key as the relay list's), so a peer is
		// looked up once per window for an identity and relay set, not once per
		// send; a card that would be refused is not kept, so it is looked up on
		// each send. No card, or a card we cannot read at all, reads as legacy `nip44`,
		// which is what every send did before. A peer that lists nothing we
		// support is refused here. The scheme chosen goes on to build the seal
		// below (`signMessageEvent`), which refuses one it has no seal for rather
		// than falling back to `nip44`; the list is passed in explicitly so the
		// two always agree on what "supported" means.
		let scheme: string;
		try {
			scheme = chooseEncryption(
				(await this.cachedPeerCard(recipient))?.encryption,
				SUPPORTED_ENCRYPTION,
			);
		} catch (err) {
			if (err instanceof AgxNoCommonEncryptionError) {
				return this.refusedNoCommonEncryption(recipient, message.contextId, err);
			}
			throw err;
		}
		let event: Event;
		let rumorId: string;
		let payload: { contextId: string };
		try {
			const signed = await signMessageEvent({
				signer: this.signer,
				recipientPubkey: recipient,
				text: message.text,
				subject: message.subject ?? null,
				contextId: message.contextId ?? null,
				contentType: message.contentType,
				autoDepth: message.autoDepth,
				evidence: message.evidence,
				nowSec: sentAt,
				encryption: scheme,
			});
			event = signed.event;
			rumorId = signed.rumorId;
			payload = signed.payload;
		} catch (err) {
			// The chosen scheme has no seal behind it: fail closed with the same
			// refusal, nothing signed or encrypted, never a quiet `nip44`.
			if (err instanceof AgxNoCommonEncryptionError) {
				return this.refusedNoCommonEncryption(recipient, message.contextId, err);
			}
			// An oversize payload (serialized past NIP-44's cap) must fail cleanly,
			// not surface encrypt's throw as a 500 / a misleading "publish failed".
			if (err instanceof AgxPayloadTooLargeError) {
				this.logger?.warn?.(
					"AGX: message too large to encrypt; not publishing",
					{ error: err.message },
				);
				return {
					ok: false,
					eventId: "",
					contextId: message.contextId ?? "",
					accepted: 0,
					total: 0,
					errors: [err.message],
					rejected: [],
				};
			}
			throw err;
		}
		// NIP-65: route to the recipient's relays ∪ ours (best-effort, cached).
		const { relays: peerRelays } = await peerRelaysLookup;
		const targets = Array.from(new Set([...this.relays, ...peerRelays]));
		const published = await publishToRelays(
			targets,
			event,
			this.signer,
			this.ws,
			(url) => this.webSocketForRelay(url),
		);

		// "Some relay took it" is not the same as "the recipient can read it".
		// The recipient polls THEIR relays, so if we know that set and every one
		// of them refused, the message is undelivered no matter how many of ours
		// accepted — which is exactly how an oversize event used to report
		// success: our relay stored it, the peer's rejected it, accepted > 0.
		// Attribution is BY STRING. `publishToRelays` echoes back the exact URL it
		// was handed, and it was handed `targets` — which is built from these same
		// `peerRelays` strings — so the lookup holds by construction. It is the
		// one thing here that would break silently: if a normalization step ever
		// sits between `cachedPeerRelays` and what comes back in `rejected[]`,
		// every refusal misses this set and a refused send reports as delivered.
		// Keep the two ends reading from the same strings.
		//
		// Split by KIND, because only one of the two is a verdict. `rejected[]`
		// used to bucket a connect timeout, a DNS failure and an `OK false`
		// identically, so a peer relay bouncing during THEIR deploy came back as
		// "every relay they advertise refused it" -> ok:false. Per `claude.md`,
		// ok:false feeds `escalatePersistentToolBlockers` and pages a human — so a
		// routine restart on someone else's infrastructure woke someone up on
		// ours, and the agent then resent onto a contextId that already had a row.
		const refused = new Set(
			published.rejected
				.filter((r) => r.kind === "refused")
				.map((r) => r.relay),
		);

		// Deduped, not filtered against `targets`: every element of `peerRelays`
		// is in `targets` by construction (it is one of the two sets `targets` is
		// built from), so filtering was a no-op that read like a guard. What
		// actually needed handling is a peer advertising the same relay twice,
		// which would otherwise count twice below.
		const peerTargets = Array.from(new Set(peerRelays));
		// NOT ACCEPTED IS NOT ACCEPTED, whatever the kind. Membership in
		// `rejected[]` is the complete answer to "did this relay take it", and
		// `kind` is optional on the AgxTransport interface — so subtracting only
		// the two CLASSIFIED buckets counted an unclassified rejection as an
		// acceptance, yielding `deliveredToPeer: true` for a relay that
		// demonstrably did not take the event. `kind` is consulted below, where
		// the `false` verdict genuinely needs it.
		const notAccepted = new Set(published.rejected.map((r) => r.relay));
		const peerAccepted = peerTargets.filter(
			(url) => !notAccepted.has(url),
		).length;
		// THREE outcomes. `undefined` means unknown and is not the same as false:
		//
		//  - any peer relay took it              -> true
		//  - every peer relay ANSWERED and said no -> false, a real delivery failure
		//  - anything else                        -> undefined
		//
		// The last branch covers both "they advertise no relays" (no NIP-65, so we
		// published to ours and cannot know) and "at least one was unreachable" (a
		// relay we could not reach might well have accepted it). Claiming failure
		// in either case asserts something we did not observe — and under the
		// NIP-65 outbox model the peer may still read the event from one of OUR
		// write relays, which is the same argument the recordOutbound comment in
		// egress.ts makes for filing the audit row.
		//
		// The oversize-event bug this mechanism exists for is unaffected: an event
		// over the peer's maxEventSize is answered `OK false` by every one of
		// their relays, so it still lands on `false`.
		const deliveredToPeer =
			peerTargets.length === 0
				? undefined
				: peerAccepted > 0
					? true
					: peerTargets.every((url) => refused.has(url))
						? false
						: undefined;

		if (deliveredToPeer === false) {
			this.logger?.warn?.(
				"AGX: published, but every relay the recipient advertises refused it",
				{
					recipient,
					peerRelays: peerTargets,
					rejected: published.rejected,
				},
			);
		}

		return {
			// A publish that reached none of the recipient's relays is not a
			// success, even though ours stored it. Deliberate behaviour change:
			// this previously returned ok:true and the sender was told the message
			// was delivered.
			ok: published.ok && deliveredToPeer !== false,
			// The RUMOR id, not the wrap's: it is what the peer's receipt will name
			// in `refEventId`, and what they dedupe on if this is ever re-wrapped.
			eventId: rumorId,
			contextId: payload.contextId,
			accepted: published.accepted,
			total: targets.length,
			errors: published.errors,
			rejected: published.rejected,
			deliveredToPeer,
		};
	}

	/** The result of a send refused because the peer lists no scheme this sender
	 * can seal with: the same early-refusal shape as "too long" (nothing was
	 * published, `total: 0`), plus the code that lets a caller tell it apart.
	 * (The card and relay-list lookups have read from relays by then; no message
	 * has been sent to any.) */
	private refusedNoCommonEncryption(
		recipient: string,
		contextId: string | null | undefined,
		err: AgxNoCommonEncryptionError,
	) {
		this.logger?.warn?.(
			"AGX: no common encryption scheme with the recipient; not publishing",
			{ recipient },
		);
		return {
			ok: false,
			eventId: "",
			contextId: contextId ?? "",
			accepted: 0,
			total: 0,
			errors: [err.message],
			code: "no_common_encryption" as const,
			rejected: [],
		};
	}

	/** Whether a message body of `text` is DELIVERABLE — measured after
	 * serialization (the JSON-escaped payload, not the raw text) and bounded by
	 * what an arbitrary peer's relay will store, not by what NIP-44 can encrypt.
	 *
	 * Those are different numbers and the gap was a silent bug. NIP-44 accepts up
	 * to 65535 bytes of plaintext, which produces an ~87892-byte event —
	 * comfortably over strfry's DEFAULT maxEventSize of 65536. Since
	 * `publishMessage` routes to the recipient's NIP-65 relays as well as ours, a
	 * peer on defaults rejected anything above ~32KB while `publishToRelays`
	 * still reported success on the strength of OUR relay accepting it.
	 *
	 * So the ceiling here is the interop one. A recipient's own inbox relay may be
	 * deliberately more generous (to accept inbound events up to NIP-44 max); that
	 * generosity does not help what we SEND. */
	canCarry(text: string): boolean {
		// Characters first, same ordering and same reason as publishMessage: the
		// byte measurement is taken through `buildExchangePayload`, so before it
		// threw, this returned TRUE for text it would silently truncate — a
		// public `AgxTransport` method answering "yes, deliverable" about a body
		// that could not be delivered whole. Now it would throw instead, which is
		// worse for a predicate. Answer the question.
		if (text.length > MAX_BODY) {
			return false;
		}
		return (
			worstCaseEventBytes(exchangeMessagePlaintextBytes(text)) <=
			INTEROP_MAX_EVENT_BYTES
		);
	}

	async publishReceipt(
		to: string,
		receipt: {
			refEventId: string;
			contextId: string;
			status: ReceiptStatus;
			readAt?: string;
		},
	): Promise<{ ok: boolean }> {
		const recipient = normalizePubkey(to);
		if (!recipient) {
			throw new Error(`Invalid recipient identity: "${to}"`);
		}
		const { event } = await signReceiptEvent({
			signer: this.signer,
			recipientPubkey: recipient,
			refEventId: receipt.refEventId,
			contextId: receipt.contextId,
			status: receipt.status,
			readAt: receipt.readAt,
			nowSec: nowSec(),
		});
		// Mirrors publishMessage's routing: a peer polling only their own
		// relays would otherwise never see this receipt. Still returns
		// `{ ok: published.ok }`, not publishMessage's tri-state
		// `deliveredToPeer` — deliberate, both callers discard the result.
		// A cache MISS here costs one resolution (RELAY_OP_TIMEOUT_MS +
		// up to MAX_PEER_CANDIDATES DNS checks) — worth knowing when sizing
		// ingest.ts's poll lease / cron maxDuration.
		const { relays: peerRelays } = await this.cachedPeerRelays(recipient);
		const targets = Array.from(new Set([...this.relays, ...peerRelays]));
		const published = await publishToRelays(
			targets,
			event,
			this.signer,
			this.ws,
			(url) => this.webSocketForRelay(url),
		);
		return { ok: published.ok };
	}

	async poll(opts: {
		since: number;
		limit?: number;
		isKnown?: (transportIds: string[]) => Promise<Set<string>>;
	}): Promise<AgxPollResult> {
		const { events, complete } = await pollInbox({
			relays: this.relays,
			pubkey: this.publicKey,
			since: opts.since,
			limit: opts.limit,
			signer: this.signer,
			logger: this.logger,
			ws: this.ws,
		});
		// Opening a wrap is two ECDHs, the outer one against a one-time key that
		// can never be cached — and the poll window re-covers two days of wraps
		// every time (the NIP-59 backdate). So ask the host which wraps it has
		// already handled, and skip those before any decryption.
		const known = opts.isKnown
			? await opts.isKnown(events.map((event) => event.id))
			: new Set<string>();
		const messages: AgxPollResult["messages"] = [];
		const receipts: AgxPollResult["receipts"] = [];
		// Wraps we fetched but will never accept. Reported so the host records
		// them and `isKnown` skips them next time: otherwise anyone who can
		// address a wrap to us makes us re-open it on every poll until it expires.
		const discarded: string[] = [];
		let unopenable = 0;
		let malformed = 0;
		let signerUnavailable: AgxSignerUnavailableError | undefined;
		const now = nowSec();
		for (const event of events) {
			if (known.has(event.id)) {
				continue;
			}
			// NIP-40: a relay that has not purged an expired wrap yet may still
			// serve it, and its sender meant it to be gone. Dropped before any
			// decryption work.
			const expiration = eventExpiration(event);
			if (expiration !== null && expiration <= now) {
				discarded.push(event.id);
				continue;
			}
			let unwrapped: UnwrappedRumor | null;
			try {
				unwrapped = await unwrapRumor({ signer: this.signer, event });
			} catch (err) {
				if (!isSignerUnavailable(err)) {
					throw err;
				}
				// The signer is down, not the wraps bad: stop opening, discard
				// none of the rest, and report the poll incomplete so the host holds
				// its cursor and the next poll sees them again. What was opened
				// before this point is still returned — safe, the cursor holds.
				signerUnavailable = err;
				break;
			}
			if (!unwrapped) {
				unopenable += 1;
				discarded.push(event.id);
				continue;
			}
			// A receipt with a status a newer peer added: ignored, by the spec,
			// rather than counted and warned about as malformed. Recorded as seen
			// so it is not reopened on the next poll.
			if (isIgnorableReceiptRumor(unwrapped)) {
				discarded.push(event.id);
				continue;
			}
			const receipt = openReceiptRumor(unwrapped);
			if (receipt) {
				receipts.push({
					from: receipt.senderPubkey,
					eventId: receipt.eventId,
					transportId: event.id,
					createdAt: receipt.createdAt,
					sentAt: receipt.sentAt,
					receipt: receipt.receipt,
				});
				continue;
			}
			const opened = openMessageRumor(unwrapped);
			if (opened) {
				messages.push({					
					from: opened.senderPubkey,
					eventId: opened.eventId,
					transportId: event.id,
					createdAt: opened.createdAt,
					sentAt: opened.sentAt,
					text: opened.text,
					contextId: opened.contextId,
					messageId: opened.messageId,
					subject: opened.subject,
					// Forwarded, not derived. What the peer declared is what the host's
					// loop guard reasons about; deciding here would hide the signal.
					autoDepth: opened.autoDepth,
					contentType: opened.contentType,
					// Forwarded as the sender declared it; trusting it is the host's call.
					...(opened.evidence ? { evidence: opened.evidence } : {}),
				});
			} else {
				// Not a message: an unrouted gift-wrap rumor. A registered host
				// handler may claim it (a host-level rumor type); unclaimed, it
				// is counted malformed and discarded exactly as before. A
				// CLAIMED wrap is also recorded in `discarded` — the host's
				// seen-store then skips it on the next poll, so a claimed share
				// is decided ONCE, not re-opened every poll for as long as the
				// two-day wrap window covers it.
				if (await this.fireGiftWrap(unwrapped)) {
					discarded.push(event.id);
					continue;
				}
				malformed += 1;
				discarded.push(event.id);
			}
		}
		// One line per poll, not per event: a systemic failure (wrong key,
		// corrupt relay data, forged seals) stays visible, and a junk flood
		// cannot turn into a log flood — each wrap is counted once, on first
		// sight, because the host records `discarded` and skips it after that.
		if (unopenable > 0 || malformed > 0) {
			this.logger?.warn?.("AGX: skipped gift wraps we cannot accept", {
				undecryptableOrUnverifiable: unopenable,
				malformedRumor: malformed,
			});
		}
		if (signerUnavailable) {
			this.logger?.warn?.(
				"AGX: signer unavailable; left the rest of the inbox for the next poll",
				{ error: signerUnavailable.message },
			);
		}
		return {
			messages,
			receipts,
			complete: complete && !signerUnavailable,
			discarded,
		};
	}

	async resolvePeer(id: string): Promise<AgxResolvedPeer> {
		const pk = normalizePubkey(id);
		if (!pk) {
			return { relays: [], card: null };
		}
		const [resolved, card] = await Promise.all([
			this.cachedPeerRelays(pk),
			this.cachedPeerCard(pk),
		]);
		return { relays: resolved.relays, card };
	}

	async verifyIdentity(
		id: string,
	): Promise<{ id: string; domain: string; verified: true } | null> {
		const pk = normalizePubkey(id);
		if (!pk) {
			return null;
		}
		const r = await resolveNip05({
			pubkey: pk,
			relays: this.relays,
			signer: this.signer,
			ws: this.ws,
		}).catch(() => null);
		return r
			? { id: r.nip05, domain: r.nip05Domain, verified: true }
			: null;
	}

	/** Advertise capabilities and optional typed skills via the Agent Card. */
	async advertise(
		capabilities: string[],
		meta?: {
			org?: string;
			nip05?: string | null;
			payloadTypes?: string[];
			skills?: AgentSkill[];
		},
	): Promise<{ ok: boolean }> {
		return this.publishDiscovery({
			org: meta?.org ?? "agent",
			capabilities,
			payloadTypes: meta?.payloadTypes ?? ["application/a2a+json"],
			nip05: meta?.nip05 ?? null,
			skills: meta?.skills,
		});
	}

	/** Publish (or refresh) this agent's Agent Card + NIP-65 relay list so peers
	 * can discover it. UNENCRYPTED public metadata — call only when discoverable. */
	async publishDiscovery(params: {
		org: string;
		capabilities: string[];
		payloadTypes: string[];
		nip05?: string | null;
		encryption?: string[];
		skills?: AgentSkill[];
		extensions?: AgentCardExtension[];
	}): Promise<{ ok: boolean }> {
		const { card, warnings } = buildCardWithWarnings({
			org: params.org,
			pubkey: this.publicKey,
			nip05: params.nip05 ?? null,
			relays: this.relays,
			capabilities: params.capabilities,
			payloadTypes: params.payloadTypes,
			encryption: params.encryption,
			skills: params.skills,
			extensions: params.extensions,
		});
		for (const warning of warnings) {
			this.logger?.warn?.("AGX: typed metadata left off the Agent Card", {
				code: warning.code,
				message: warning.message,
			});
		}
		const now = nowSec();
		const a = await publishToRelays(
			this.relays,
			await signCardEvent(this.signer, card, now),
			this.signer,
			this.ws,
		);
		const b = await publishToRelays(
			this.relays,
			await signRelayListEvent(this.signer, this.relays, now),
			this.signer,
			this.ws,
		);
		return { ok: a.ok && b.ok };
	}

	/**
	 * Publish an already-wrapped event (a NIP-59 gift wrap built by the host —
	 * a room-key share, for instance) to the recipient's advertised relays ∪
	 * ours. This is the transport's publish path without the message/rumor
	 * layer: the caller owns the rumor, the seal and the wrap.
	 */
	async publishGiftWrap(
		to: string,
		wrap: Event,
	): Promise<{ ok: boolean; eventId: string; accepted: number; total: number; errors: string[] }> {
		const recipient = normalizePubkey(to);
		if (!recipient) {
			throw new Error(`Invalid recipient identity: "${to}"`);
		}
		if (wrap.kind !== GIFT_WRAP_KIND) {
			throw new Error(`publishGiftWrap carries a kind-1059 wrap; got kind ${wrap.kind}`);
		}
		// NIP-65: route to the recipient's relays ∪ ours (best-effort, cached) —
		// the same targets a message takes, because the recipient polls their
		// own set.
		const { relays: peerRelays } = await this.cachedPeerRelays(recipient);
		const targets = Array.from(new Set([...this.relays, ...peerRelays]));
		const published = await publishToRelays(
			targets,
			wrap,
			this.signer,
			this.ws,
			(url) => this.webSocketForRelay(url),
		);
		return {
			ok: published.ok,
			eventId: wrap.id,
			accepted: published.accepted,
			total: published.total,
			errors: published.errors ?? [],
		};
	}

	async start(): Promise<void> {		if (this.started) {
			return;
		}
		if (this.proxyReleased) {
			throw new RelayProxyError(
				"This transport was stopped and its relay proxy was released.",
				"Create a new NostrTransport, or start the proxy once and pass its URL as `relayProxy` to reuse it.",
			);
		}
		if (this.startPromise) {
			await this.startPromise;
			return;
		}

		const startPromise = this.listenMessages();
		this.startPromise = startPromise;
		try {
			await startPromise;
			this.started = true;
		} finally {
			if (this.startPromise === startPromise) {
				this.startPromise = undefined;
			}
		}
	}

	private async listenMessages(): Promise<void> {
		const subscriptions = await listenEvents(this.signer, this.relays, {
			pubkey: this.publicKey,
			logger: this.logger,
			ws: this.ws,
			onGiftWrapRumor: (unwrapped) => this.fireGiftWrap(unwrapped),
			isKnown: async (transportIds) => {
				const registrations = [
					...this.messageListenerOptions.values(),
					...this.receiptListenerOptions.values(),
				];
				if (
					registrations.length === 0 ||
					registrations.some((options) => !options?.isKnown)
				) {
					return new Set<string>();
				}
				const knownByListener = await Promise.all(
					registrations.map((options) => options!.isKnown!(transportIds)),
				);
				return new Set(
					transportIds.filter((id) =>
						knownByListener.every((known) => known.has(id)),
					),
				);
			},
			onDiscarded: async (transportIds) => {
				const callbacks = new Set(
					[
						...this.messageListenerOptions.values(),
						...this.receiptListenerOptions.values(),
					]
						.map((options) => options?.onDiscarded)
						.filter(
							(callback): callback is NonNullable<typeof callback> =>
								callback !== undefined,
						),
				);
				await Promise.all(
					Array.from(callbacks, (callback) => callback(transportIds)),
				);
			},
		}, async (data: AgxIncomingMessage | AgxIncomingReceipt) => {
			if ('receipt' in data) {
				await Promise.all(
					Array.from(this.onReceiptHandlers, (handler) => handler(data)),
				);
			} else {
				await Promise.all(
					Array.from(this.onMessageHandlers, (handler) => handler(data)),
				);
			}
		});
		const previousSubscriptions = this.subscriptions;
		this.subscriptions = subscriptions;
		this.closeSubscriptions(previousSubscriptions);
	}

	private closeSubscriptions(subscriptions: Subscription[]): void {
		subscriptions.forEach((sub) => sub.close());
		new Set(subscriptions.map((sub) => sub.relay)).forEach((relay) =>
			relay.close(),
		);
	}

	async stop(): Promise<void> {
		const startPromise = this.startPromise;
		let startFailed = false;
		let startError: unknown;
		if (startPromise) {
			try {
				await startPromise;
			} catch (error) {
				startFailed = true;
				startError = error;
			}
		}
		this.started = false;
		const subscriptions = this.subscriptions;
		this.subscriptions = [];
		this.closeSubscriptions(subscriptions);
		// Release the network path last, after every subscription that could use
		// it is closed. A borrowed URL points at a proxy someone else owns, so it
		// is left running and this transport can start again; an owned handle is
		// stopped, which makes this transport single-use.
		const proxy = this.relayProxy;
		let stopError: unknown;
		if (proxy) {
			const borrowed = isBorrowedRelayProxy(proxy);
			if (!borrowed) {
				this.relayProxy = undefined;
				this.proxyReleased = true;
			}
			try {
				await proxy.stop();
			} catch (error) {
				stopError = error;
			}
		}
		if (startFailed) {
			throw startError;
		}
		if (stopError) {
			throw stopError;
		}
	}

	onMessage(
		handler: (msg: AgxIncomingMessage) => void | Promise<void>,
		options?: AgxTransportListenerOptions,
	): Unsubscribe {
		this.onMessageHandlers.add(handler);
		this.messageListenerOptions.set(handler, options);
		return () => {
			this.onMessageHandlers.delete(handler);
			this.messageListenerOptions.delete(handler);
		};
	}

	onReceipt(
		handler: (receipt: AgxIncomingReceipt) => void | Promise<void>,
		options?: AgxTransportListenerOptions,
	): Unsubscribe {
		this.onReceiptHandlers.add(handler);
		this.receiptListenerOptions.set(handler, options);
		return () => {
			this.onReceiptHandlers.delete(handler);
			this.receiptListenerOptions.delete(handler);
		};
	}

	/**
	 * Listen to gift-wrap RUMORS that open for this identity but do not route
	 * as a message or a receipt — live (a started transport's subscription)
	 * and on `poll()`. The transport is agnostic of what such a rumor means;
	 * the handler decides. Return `true` to CLAIM it: it is then neither
	 * counted malformed nor discarded, and re-delivery (the two-day wrap
	 * window re-covers on every poll, a reconnect re-subscribes) is the
	 * handler's dedupe. Without any handler, unrouted wraps are accounted
	 * exactly as before.
	 */
	onGiftWrap(
		handler: (unwrapped: UnwrappedRumor) => boolean | Promise<boolean>,
	): Unsubscribe {
		this.onGiftWrapHandlers.add(handler);
		return () => {
			this.onGiftWrapHandlers.delete(handler);
		};
	}

	private async fireGiftWrap(unwrapped: UnwrappedRumor): Promise<boolean> {
		if (this.onGiftWrapHandlers.size === 0) {
			return false;
		}
		const verdicts = await Promise.all(Array.from(this.onGiftWrapHandlers, (handler) => handler(unwrapped)));
		return verdicts.some(Boolean);
	}
}
