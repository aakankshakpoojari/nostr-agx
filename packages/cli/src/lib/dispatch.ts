import { CARD_KIND, fetchByFilterWithStatus, hasCommonEncryption, parsePeerCard, toNpub, type WebSocketImpl } from "@nostr-agx/nostr";
import type { Event } from "nostr-tools";
import type { AgxLogger } from "@nostr-agx/core";

/**
 * `ctx.spawn` dispatch, `existing` mode: find an agent that advertises a
 * capability, through the same trust rules a direct request needs.
 *
 * Pipeline: a bounded card scan over the profile's relays (kind 11337, the
 * SSRF/fan-out discipline of `@nostr-agx/nostr` discovery) → capability match →
 * the caller's allowlist predicate (default-deny: discovery finds candidates,
 * authorization decides) → a peer this agent can send to (its card lists a
 * scheme in common) → deterministic pick. Cards are claims; the allowlist
 * is the decision.
 */

export interface DispatchCandidate {
	/** Hex pubkey (the request target's wire form). */
	pubkey: string;
	npub: string;
	nip05: string | null;
	capabilities: string[];
	/** The card's `encryption` list, only when the card has the field; no field
	 * reads as legacy `nip44`. */
	encryption?: string[];
}

export interface CardScanResult {
	candidates: DispatchCandidate[];
	/** Whether any relay answered at all. `false` means UNKNOWN, not empty: a
	 * relay outage must not read as "no agent serves this capability". */
	reachable: boolean;
}

/** Ceiling on distinct cards one scan admits (fan-out discipline). */
const MAX_CANDIDATES = 100;

export async function scanAgentCards(params: {
	relays: string[];
	limit?: number;
	/** Dial the scan through this WebSocket (e.g. the tailnet's SOCKS5-proxied
	 * impl), so cards on relays only reachable there are still found. */
	ws?: WebSocketImpl;
}): Promise<CardScanResult> {
	if (params.relays.length === 0) {
		return { candidates: [], reachable: false };
	}
	const { events, answered } = await fetchByFilterWithStatus({
		relays: params.relays,
		filter: { kinds: [CARD_KIND], limit: params.limit ?? MAX_CANDIDATES },
		ws: params.ws,
	});
	const byPubkey = new Map<string, DispatchCandidate>();
	for (const event of events) {
		const card = parsePeerCard(event as Event);
		if (!card || byPubkey.has(event.pubkey)) {
			continue;
		}
		byPubkey.set(event.pubkey, {
			pubkey: event.pubkey,
			npub: toNpub(event.pubkey),
			nip05: card.nip05,
			capabilities: card.capabilities,
			...(card.encryption === undefined ? {} : { encryption: card.encryption }),
		});
	}
	const candidates = [...byPubkey.values()];
	return { candidates: candidates.slice(0, MAX_CANDIDATES), reachable: answered > 0 };
}

/**
 * Deterministic pick among the candidates that serve `capability`, pass the
 * allowlist predicate, and can be sent to: a peer whose card lists no scheme in
 * common would only have the request refused, while another peer may serve the
 * same capability. Order: a claimed NIP-05 first (a verifiable identity is
 * the better claim — live verification plugs in here without API change), then
 * pubkey order so the same scan always picks the same agent.
 */
export function pickPeer(
	candidates: DispatchCandidate[],
	capability: string,
	opts?: { allowed?: (pubkey: string) => boolean },
): DispatchCandidate | null {
	const eligible = candidates
		.filter((c) => c.capabilities.includes(capability))
		.filter((c) => opts?.allowed?.(c.pubkey) ?? true)
		.filter((c) => hasCommonEncryption(c.encryption))
		.sort((a, b) => Number(b.nip05 != null) - Number(a.nip05 != null) || (a.pubkey < b.pubkey ? -1 : 1));
	return eligible[0] ?? null;
}

/** Resolve a capability to a peer npub (or null when nothing serves it). */
export async function resolveCapabilityPeer(params: {
	capability: string;
	relays: string[];
	allowed: (pubkey: string) => boolean;
	ws?: WebSocketImpl;
	logger?: AgxLogger;
}): Promise<string | null> {
	const scan = await scanAgentCards({ relays: params.relays, ws: params.ws });
	if (!scan.reachable) {
		params.logger?.warn?.("card scan: no relay answered — dispatch says UNKNOWN, not empty");
	}
	const picked = pickPeer(scan.candidates, params.capability, { allowed: params.allowed });
	if (!picked) {
		return null;
	}
	// Requests run on hex pubkeys.
	return picked.pubkey;
}
