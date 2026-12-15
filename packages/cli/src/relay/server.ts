import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
	createServer as createTlsServer,
	type Server as TlsServer,
} from "node:https";
import type { AddressInfo } from "node:net";
import WebSocket, { WebSocketServer } from "ws";
import { NIP11_MEDIA_TYPE, relayInformation } from "../lib/relay-information.js";

/**
 * A minimal in-process NIP-01 relay for local development.
 *
 * Why not a real relay in Docker: a client that dials `wss://` only needs TLS,
 * and neither nostr-rs-relay nor strfry terminates it, so a real relay drags in a
 * proxy and a self-signed CA — infrastructure that tests transport security
 * rather than the exchange flow.
 * This serves plain `ws`; a host that requires `wss://` pairs it with a
 * WebSocket implementation that downgrades `wss://localhost` (localhost only, so
 * it cannot mask a scheme bug against a real host).
 *
 * Implements only what `@nostr-agx/nostr`'s relay pool uses: EVENT publish with an OK
 * reply, REQ with filters + EOSE and live matching events, CLOSE, NIP-01
 * replaceable events (kinds 0, 3, and 10000–19999 such as 11337 cards and 10002
 * relay lists), NIP-09 deletions (kind 5), and NIP-40 (expired events are not
 * served). It is a permissive fake: no kind allow-list, no NIP-13
 * proof-of-work or expiration-required check — those belong to a production
 * relay's write policy.
 */

export interface RelayEvent {
	id: string;
	pubkey: string;
	created_at: number;
	kind: number;
	tags: string[][];
	content: string;
	sig: string;
}

interface Filter {
	ids?: string[];
	kinds?: number[];
	authors?: string[];
	since?: number;
	until?: number;
	limit?: number;
	[tagFilter: string]: unknown;
}

function isReplaceableKind(kind: number): boolean {
	return kind === 0 || kind === 3 || (kind >= 10_000 && kind < 20_000);
}

/** NIP-01 tie-breaker: newer `created_at` wins; on equal timestamp, lowest `id` wins. */
function isNewerReplaceable(candidate: RelayEvent, existing: RelayEvent): boolean {
	if (candidate.created_at !== existing.created_at) {
		return candidate.created_at > existing.created_at;
	}
	return candidate.id < existing.id;
}

function applyDeletion(stored: RelayEvent[], deletion: RelayEvent): void {
	const deletedIds = new Set<string>();
	const deletedAddresses: Array<{ kind: number; dTag: string }> = [];
	for (const tag of deletion.tags) {
		if (tag[0] === "e" && tag[1]) {
			deletedIds.add(tag[1]);
		} else if (tag[0] === "a" && tag[1]) {
			const parts = tag[1].split(":");
			const kind = Number(parts[0]);
			if (
				parts.length >= 3 &&
				Number.isInteger(kind) &&
				parts[1] === deletion.pubkey
			) {
				deletedAddresses.push({ kind, dTag: parts.slice(2).join(":") });
			}
		}
	}
	if (deletedIds.size === 0 && deletedAddresses.length === 0) {
		return;
	}
	for (let i = stored.length - 1; i >= 0; i -= 1) {
		const ev = stored[i];
		if (ev.pubkey !== deletion.pubkey) {
			continue;
		}
		if (deletedIds.has(ev.id)) {
			stored.splice(i, 1);
			continue;
		}
		if (ev.created_at <= deletion.created_at) {
			const evDTag = ev.tags.find((t) => t[0] === "d")?.[1] ?? "";
			const matchedAddr = deletedAddresses.some(
				(addr) => addr.kind === ev.kind && addr.dTag === evDTag,
			);
			if (matchedAddr) {
				stored.splice(i, 1);
			}
		}
	}
}

/** Store an event according to NIP-01/NIP-09 rules; returns false if superseded/duplicate. */
function storeEvent(stored: RelayEvent[], ev: RelayEvent): boolean {
	if (stored.some((existing) => existing.id === ev.id)) {
		return false;
	}
	if (isReplaceableKind(ev.kind)) {
		for (const existing of stored) {
			if (existing.pubkey === ev.pubkey && existing.kind === ev.kind) {
				if (!isNewerReplaceable(ev, existing)) {
					return false;
				}
			}
		}
		for (let i = stored.length - 1; i >= 0; i -= 1) {
			const existing = stored[i];
			if (existing.pubkey === ev.pubkey && existing.kind === ev.kind) {
				stored.splice(i, 1);
			}
		}
	}
	if (ev.kind === 5) {
		applyDeletion(stored, ev);
	}
	stored.unshift(ev);
	return true;
}

/** NIP-40: a relay must not serve an event past its `expiration`. Every AGX
 * gift wrap carries one, so without this a local run would keep delivering
 * what production has already purged. */
function isExpired(ev: RelayEvent): boolean {
	const tag = ev.tags.find((t) => t[0] === "expiration");
	const at = tag ? Number(tag[1]) : Number.NaN;
	return Number.isFinite(at) && at <= Math.floor(Date.now() / 1000);
}

function matches(filter: Filter, ev: RelayEvent): boolean {
	if (isExpired(ev)) {
		return false;
	}
	if (filter.ids && !filter.ids.includes(ev.id)) {
		return false;
	}
	if (filter.kinds && !filter.kinds.includes(ev.kind)) {
		return false;
	}
	if (filter.authors && !filter.authors.includes(ev.pubkey)) {
		return false;
	}
	if (typeof filter.since === "number" && ev.created_at < filter.since) {
		return false;
	}
	if (typeof filter.until === "number" && ev.created_at > filter.until) {
		return false;
	}
	// Tag filters (`#p`, `#e`, …) — the exchange polls its inbox by `#p`, so this
	// is not optional decoration.
	for (const [key, value] of Object.entries(filter)) {
		if (!key.startsWith("#") || !Array.isArray(value)) {
			continue;
		}
		const tagName = key.slice(1);
		const hit = ev.tags.some(
			(t) => t[0] === tagName && (value as string[]).includes(t[1] ?? ""),
		);
		if (!hit) {
			return false;
		}
	}
	return true;
}

export interface RelayOptions {
	port?: number;
	/** Also serve `wss://` on `tlsPort` using this key pair. */
	tls?: { cert: string; key: string; port: number };
	/** Called for every accepted event — powers `agx relay --verbose`. */
	onEvent?: (event: RelayEvent) => void;
	onRequest?: (filters: Filter[], matched: number) => void;
}

export interface RunningRelay {
	port: number;
	/** The `wss://` port, when TLS was requested and bound. */
	tlsPort: number | null;
	/** Addresses actually bound (127.0.0.1 always; ::1 when available). */
	addresses: string[];
	events: () => RelayEvent[];
	byAuthor: (pubkey: string, kind: number) => RelayEvent[];
	clear: () => void;
	close: () => Promise<void>;
}

interface RelaySubscription {
	socket: WebSocket;
	id: string;
	filters: Filter[];
}

function attach(
	server: Server | TlsServer,
	stored: RelayEvent[],
	subscriptions: Set<RelaySubscription>,
	options: RelayOptions,
): WebSocketServer {
	const wss = new WebSocketServer({ server });
	// NIP-11: say what this relay is to a plain GET that asks for it. Any other plain
	// request is left as it was. The `Access-Control-*` headers NIP-11 asks for are left
	// out on purpose, so a page on another site cannot read the answer. A page that
	// rebinds its DNS name to this machine can, until the relay checks `Host`.
	server.on("request", (req: IncomingMessage, res: ServerResponse) => {
		if (req.method !== "GET" || !(req.headers.accept ?? "").includes(NIP11_MEDIA_TYPE)) {
			return;
		}
		res.writeHead(200, { "content-type": NIP11_MEDIA_TYPE });
		res.end(JSON.stringify(relayInformation()));
	});
	wss.on("connection", (socket) => {
		const connectionSubscriptions = new Map<string, RelaySubscription>();
		socket.on("close", () => {
			for (const subscription of connectionSubscriptions.values()) {
				subscriptions.delete(subscription);
			}
			connectionSubscriptions.clear();
		});
		socket.on("message", (raw) => {
			let msg: unknown;
			try {
				msg = JSON.parse(raw.toString());
			} catch {
				return;
			}
			if (!Array.isArray(msg)) {
				return;
			}
			const [verb] = msg;

			if (verb === "EVENT") {
				const ev = msg[1] as RelayEvent;
				const accepted = storeEvent(stored, ev);
				socket.send(JSON.stringify(["OK", ev.id, true, ""]));
				if (!accepted) {
					return;
				}
				options.onEvent?.(ev);
				for (const subscription of subscriptions) {
					if (
						subscription.socket.readyState === WebSocket.OPEN &&
						subscription.filters.some((filter) => matches(filter, ev))
					) {
						subscription.socket.send(
							JSON.stringify(["EVENT", subscription.id, ev]),
						);
					}
				}
				return;
			}

			if (verb === "REQ") {
				const subId = msg[1] as string;
				const filters = msg.slice(2) as Filter[];
				const previous = connectionSubscriptions.get(subId);
				if (previous) {
					subscriptions.delete(previous);
				}
				const subscription = { socket, id: subId, filters };
				connectionSubscriptions.set(subId, subscription);
				subscriptions.add(subscription);
				let matched = 0;
				for (const filter of filters) {
					const limit = filter.limit ?? 500;
					const hits = stored
						.filter((ev) => matches(filter, ev))
						.sort((a, b) => b.created_at - a.created_at)
						.slice(0, limit);
					matched += hits.length;
					for (const ev of hits) {
						socket.send(JSON.stringify(["EVENT", subId, ev]));
					}
				}
				socket.send(JSON.stringify(["EOSE", subId]));
				options.onRequest?.(filters, matched);
				return;
			}

			if (verb === "CLOSE") {
				const subId = msg[1] as string;
				const subscription = connectionSubscriptions.get(subId);
				if (subscription) {
					subscriptions.delete(subscription);
					connectionSubscriptions.delete(subId);
				}
				socket.send(JSON.stringify(["CLOSED", subId, ""]));
			}
		});
	});
	return wss;
}

/**
 * Bind, THEN attach the WebSocketServer — never the other way round.
 *
 * `ws` forwards the underlying server's `error` event onto the WebSocketServer.
 * Attached before the bind, a failed bind (`EAFNOSUPPORT` for `::1` on a host
 * with no IPv6) is re-emitted on a WebSocketServer with no listener, which
 * throws and kills the process — so the "best-effort" IPv6 listener took the
 * whole relay down on exactly the hosts it was meant to tolerate. Returns null
 * when the bind fails, leaving nothing attached to clean up.
 */
async function bindRelay(
	server: Server | TlsServer,
	port: number,
	host: string,
	stored: RelayEvent[],
	subscriptions: Set<RelaySubscription>,
	options: RelayOptions,
): Promise<WebSocketServer | null> {
	if (!(await listen(server, port, host))) {
		return null;
	}
	return attach(server, stored, subscriptions, options);
}

function listen(
	server: Server | TlsServer,
	port: number,
	host: string,
): Promise<boolean> {
	return new Promise((resolve) => {
		const onError = () => {
			server.removeListener("error", onError);
			resolve(false);
		};
		server.once("error", onError);
		server.listen(port, host, () => {
			server.removeListener("error", onError);
			resolve(true);
		});
	});
}

/**
 * Start the relay on both loopback families.
 *
 * Binding only `127.0.0.1` is fine under a test runner that dials the literal
 * address, but a long-lived relay is dialed as `localhost`, which resolves to
 * `::1` first on many machines — producing an 8-second connect timeout rather
 * than a refusal, which is a genuinely confusing way to lose an afternoon.
 * The IPv6 listener is best-effort: hosts without IPv6 simply skip it.
 */
export async function startRelay(
	options: RelayOptions = {},
): Promise<RunningRelay> {
	const stored: RelayEvent[] = [];
	const subscriptions = new Set<RelaySubscription>();
	const requested = options.port ?? 7447;
	const addresses: string[] = [];

	const v4 = createServer();
	const wssV4 = await bindRelay(
		v4,
		requested,
		"127.0.0.1",
		stored,
		subscriptions,
		options,
	);
	if (!wssV4) {
		throw new Error(
			`Could not bind 127.0.0.1:${requested} — is another agx relay already running?`,
		);
	}
	const port = (v4.address() as AddressInfo).port;
	addresses.push(`127.0.0.1:${port}`);

	const v6 = createServer();
	const wssV6 = await bindRelay(v6, port, "::1", stored, subscriptions, options);
	if (wssV6) {
		addresses.push(`[::1]:${port}`);
	}

	// The TLS listener shares the SAME event store, so a card published over
	// wss:// is immediately readable over ws:// and vice versa. That is the whole
	// point: a TLS client dials wss://, the CLI dials ws://, and they must see one relay.
	let tlsV4: TlsServer | null = null;
	let tlsWss: WebSocketServer | null = null;
	let tlsV6: TlsServer | null = null;
	let tlsWssV6: WebSocketServer | null = null;
	let tlsPort: number | null = null;
	if (options.tls) {
		tlsV4 = createTlsServer({
			cert: options.tls.cert,
			key: options.tls.key,
		});
		tlsWss = await bindRelay(
			tlsV4,
			options.tls.port,
			"127.0.0.1",
			stored,
			subscriptions,
			options,
		);
		if (!tlsWss) {
			throw new Error(
				`Could not bind 127.0.0.1:${options.tls.port} for TLS — is the port already in use?`,
			);
		}
		tlsPort = (tlsV4.address() as AddressInfo).port;
		addresses.push(`127.0.0.1:${tlsPort} (wss)`);

		// Both loopback families, for the same reason as the plain listener — and
		// it matters MORE here: `localhost` resolves to `::1` first on macOS, so a
		// v4-only TLS listener refuses every `wss://localhost` dial while the plain
		// port keeps working, which looks like a TLS problem rather than a binding
		// one.
		tlsV6 = createTlsServer({
			cert: options.tls.cert,
			key: options.tls.key,
		});
		tlsWssV6 = await bindRelay(
			tlsV6,
			tlsPort,
			"::1",
			stored,
			subscriptions,
			options,
		);
		if (tlsWssV6) {
			addresses.push(`[::1]:${tlsPort} (wss)`);
		}
	}

	return {
		port,
		tlsPort,
		addresses,
		events: () => [...stored],
		byAuthor: (pubkey, kind) =>
			stored
				.filter((e) => e.pubkey === pubkey && e.kind === kind)
				.sort((a, b) => b.created_at - a.created_at),
		clear: () => {
			stored.length = 0;
		},
		close: async () => {
			// A null WebSocketServer is a listener whose bind failed — nothing to shut.
			const shut = (
				wss: WebSocketServer | null,
				http: Server | TlsServer | null,
			) =>
				new Promise<void>((resolve) => {
					if (!wss || !http) {
						resolve();
						return;
					}
					for (const client of wss.clients) {
						client.terminate();
					}
					wss.close(() => http.close(() => resolve()));
				});
			await Promise.all([
				shut(wssV4, v4),
				shut(wssV6, v6),
				shut(tlsWss, tlsV4),
				shut(tlsWssV6, tlsV6),
			]);
		},
	};
}