import { effectiveProfile, updateProfile } from "./config.js";
import { profileDir } from "./paths.js";
import { rememberSecret } from "./secrets.js";
import { KeyShareSeenStore } from "./store/keyshare-seen-store.js";

/**
 * Key-share ingestion policy, shared by `agx room receive` and `serve`'s
 * inbox listener, so a rotation lands on a long-running serve WITHOUT a
 * manual step and `room receive` behaves identically.
 *
 * Receiving side, default-deny: a share from a peer not on THIS profile's
 * allowlist is refused and dropped — never stored, never echoed. A share is
 * imported into the profile's per-room keyring (`roomKeys`), every resolved
 * key is remembered for redaction, and only room ids are ever reported.
 */

export interface KeyShareIngest {
	from: string;
	room: string;
	/** 64-hex room key, as the transport parser validated it. */
	key: string;
	wrapId: string;
}

export interface KeyShareIngestOutcome {
	accepted: "imported" | "already-armed" | "refused";
	room: string;
	/** Never key material. */
	reason?: string;
}

/** Ingest one share. `keyringChanged` is true when the profile's `roomKeys`
 * gained a NEW key for `room` — the caller uses that to re-arm live room
 * clients. */
export function ingestKeyShare(
	share: KeyShareIngest,
	options: {
		profileName: string;
		/** Hex pubkeys whose shares this profile accepts. */
		allowlist: string[];
		seen: KeyShareSeenStore;
	},
): KeyShareIngestOutcome {
	// The seen journal decides FIRST: a wrap already decided on is never
	// re-decided — the two-day inbox window re-covers old shares on every
	// poll, and a rotation's new key must not lose to a stale one by page
	// order. (A failed decision below leaves the wrap unseen and retried.)
	if (options.seen.has(share.wrapId)) {
		return { accepted: "already-armed", room: share.room };
	}
	if (!options.allowlist.includes(share.from)) {
		options.seen.record(share.wrapId);
		return {
			accepted: "refused",
			room: share.room,
			reason: `key share from a peer not on this profile's allowlist (${share.from.slice(0, 8)}…) — dropped, never stored`,
		};
	}
	const profile = effectiveProfile(options.profileName);
	const roomKeys = { ...(profile.roomKeys ?? {}) };	if (roomKeys[share.room] === share.key) {
		options.seen.record(share.wrapId);
		return { accepted: "already-armed", room: share.room };
	}
	roomKeys[share.room] = share.key;
	updateProfile(options.profileName, { roomKeys });
	rememberSecret(share.key);
	options.seen.record(share.wrapId);
	return { accepted: "imported", room: share.room };
}

export function newSeenStore(profileName: string): KeyShareSeenStore {
	return new KeyShareSeenStore(profileDir(profileName));
}
