import { effectiveProfile, updateProfile } from "./config.js";
import { profileDir } from "./paths.js";
import { rememberSecret } from "./secrets.js";
import { RoomStore } from "./store/room-store.js";
import { KeyShareSeenStore } from "./store/keyshare-seen-store.js";

/**
 * Key-share ingestion policy, shared by `agx room receive` and `serve`'s
 * inbox listener, so a rotation lands on a long-running serve WITHOUT a
 * manual step and `room receive` behaves identically.
 *
 * Receiving side, default-deny, in decision order:
 * 1. a wrap already decided on is never re-decided (the seen journal);
 * 2. the sender must be on THIS profile's allowlist;
 * 3. the sender must be the room's recorded key ADMIN — the room's key is
 *    the admin's to give, never any allowed peer's (a share that replaces an
 *    armed key from an ordinary member would make every later body unreadable
 *    to the room's real members). The admin is `roomKeyAdmin` once a share
 *    recorded it, else the local room record's `requester`; a room with
 *    neither record nor admin accepts its FIRST share and records the sender
 *    as its admin from then on;
 * 4. the key must not be one a rotation retired, and must not predate the
 *    newest share the room already accepted — the two-day replay window
 *    re-covers old shares in no fixed order and the wrap timestamps are
 *    backdated, so the share RUMOR's mint time is the ordering signal.
 *
 * A share is imported into the profile's per-room keyring (`roomKeys`), the
 * key it replaces is retired for decryption (`roomKeysRetired`), every
 * resolved key is remembered for redaction, and only room ids are ever
 * reported.
 */

export interface KeyShareIngest {
	from: string;
	room: string;
	/** 64-hex room key, as the transport parser validated it. */
	key: string;
	wrapId: string;
	/** The share rumor's mint time (seconds), when the transport carried it. */
	at?: number;
}

export interface KeyShareIngestOutcome {
	accepted: "imported" | "already-armed" | "refused";
	room: string;
	/** Never key material. */
	reason?: string;
}

export interface KeyShareIngestOptions {
	profileName: string;
	/** Hex pubkeys whose shares this profile accepts at all. */
	allowlist: string[];
	seen: KeyShareSeenStore;
}

/** Ingest one share. `keyringChanged` is true when the profile's `roomKeys`
 * gained a NEW key for `room` — the caller uses that to re-arm live room
 * clients. */
export function ingestKeyShare(share: KeyShareIngest, options: KeyShareIngestOptions): KeyShareIngestOutcome {
	// The seen journal decides FIRST: a wrap already decided on is never
	// re-decided — the two-day inbox window re-covers old shares on every
	// poll, and a rotation's new key must not lose to a stale one by page
	// order. (A failed decision below leaves the wrap unseen and retried.)
	if (options.seen.has(share.wrapId)) {
		return { accepted: "already-armed", room: share.room };
	}
	const drop = (reason: string): KeyShareIngestOutcome => {
		options.seen.record(share.wrapId);
		return { accepted: "refused", room: share.room, reason };
	};
	if (!options.allowlist.includes(share.from)) {
		return drop(
			`key share from a peer not on this profile's allowlist (${share.from.slice(0, 8)}…) — dropped, never stored`,
		);
	}
	const profile = effectiveProfile(options.profileName);
	// Room authority: the recorded key admin, else the local room record's
	// requester. A room with neither accepts its first share (bootstrap) and
	// records the sender as its admin — from then on, only that admin may
	// set or replace the key.
	const record = new RoomStore(profileDir(options.profileName)).byChannel(share.room);
	const admin = profile.roomKeyAdmin[share.room] ?? record?.requester ?? undefined;
	if (admin !== undefined && admin !== share.from) {
		return drop(
			`key share for room ${share.room.slice(0, 8)} from ${share.from.slice(0, 8)}… is not this room's recorded key admin — dropped, never stored`,
		);
	}
	// Rotation order: a retired key is a rotation's outgoing one arriving out
	// of order (a restart replays the two-day window in no fixed order), and
	// a share minted before the newest accepted one predates the room's
	// current key. Neither may re-arm over what this profile holds now.
	const retired = profile.roomKeysRetired[share.room] ?? [];
	if (retired.includes(share.key)) {
		return drop(
			`stale key share for room ${share.room.slice(0, 8)}: a key a rotation already retired — dropped`,
		);
	}
	const sharedAt = profile.roomKeysSharedAt[share.room];
	if (share.at !== undefined && sharedAt !== undefined && share.at < sharedAt) {
		return drop(
			`stale key share for room ${share.room.slice(0, 8)} (minted before the share already accepted) — dropped`,
		);
	}
	const roomKeys = { ...(profile.roomKeys ?? {}) };
	const outgoing = roomKeys[share.room];
	if (outgoing === share.key) {
		options.seen.record(share.wrapId);
		// The same key again — still advance the ordering record when the
		// transport carried a mint time, so a stale OLDER share stays stale.
		if (share.at !== undefined && (sharedAt === undefined || share.at > sharedAt)) {
			updateProfile(options.profileName, {
				roomKeysSharedAt: { ...profile.roomKeysSharedAt, [share.room]: share.at },
			});
		}
		return { accepted: "already-armed", room: share.room };
	}
	roomKeys[share.room] = share.key;
	const nextRetired = {
		...(profile.roomKeysRetired ?? {}),
		[share.room]: outgoing ? [...new Set([...retired, outgoing])] : retired,
	};
	const nextSharedAt =
		share.at !== undefined
			? { ...profile.roomKeysSharedAt, [share.room]: Math.max(share.at, sharedAt ?? 0) }
			: profile.roomKeysSharedAt;
	updateProfile(options.profileName, {
		roomKeys,
		roomKeysRetired: nextRetired,
		roomKeysSharedAt: nextSharedAt,
		roomKeyAdmin: admin === share.from ? profile.roomKeyAdmin : { ...profile.roomKeyAdmin, [share.room]: share.from },
	});
	rememberSecret(share.key);
	options.seen.record(share.wrapId);
	return { accepted: "imported", room: share.room };
}

export function newSeenStore(profileName: string): KeyShareSeenStore {
	return new KeyShareSeenStore(profileDir(profileName));
}
