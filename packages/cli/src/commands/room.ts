import {
	assertNotTaskEnvelope,
	createRoom,
	decodeRoomKey,
	encodeRoomKey,
	generateRoomKey,
	mintOwnerAttestation,
	postStatus,
	receiveKeyShare,
	settleRoom,
	shareRoomKey,
	staffRoom,
	type StaffReport,
} from "@nostr-agx/buzz";
import { MAX_WRAP_BACKDATE_SEC, pollInbox, toNpub } from "@nostr-agx/nostr";
import { resolveProfileName, updateProfile } from "../lib/config.js";
import { AgxCliError, EXIT, usageError } from "../lib/errors.js";
import { loadIdentity, loadIdentityFile } from "../lib/identity.js";
import { connectRoomRelay, resolveRoomRelayUrl, resolveRoomSocket } from "../lib/room-relay.js";
import { emitStdoutJson, info, isJsonMode, json, kv, notice, say, table, warn } from "../lib/output.js";
import { profileDir } from "../lib/paths.js";
import { effectiveProfile } from "../lib/config.js";
import { toDisplayNpub, toHexPubkey } from "../lib/peer.js";
import { rememberSecret } from "../lib/secrets.js";
import { readStdin } from "../lib/stdin.js";
import { createTransport, makeLogger } from "../lib/transport.js";
import { RoomStore } from "../lib/store/room-store.js";
import { ingestKeyShare, newSeenStore } from "../lib/keyshare-ingest.js";

/**
 * NIP-29 room collaboration against a self-hosted Buzz relay.
 *
 * Rooms carry coordination only. A room message is never a task envelope —
 * `postStatus` refuses one, and every status line these commands publish is
 * prose. Task payloads stay on the 1:1 transport (`agx request` / `agx send`).
 */

export interface RoomCreateOptions {
	profile?: string;
	/** PEM file to trust for a wss:// room relay with a private CA. */
	ca?: string;
	topic?: string;
	name?: string;
	channelType?: string;
	participant?: string[];
	ttl?: string;
	relay?: string;
}

export interface RoomStaffOptions {
	profile?: string;
	role?: string;
	ca?: string;
	relay?: string;
}

export interface RoomPostOptions {
	profile?: string;
	status?: string;
	ca?: string;
	relay?: string;
	/** Client-side room encryption key (hex/base64), from `--room-key`.
	 * Default: AGX_ROOM_KEY, then the profile's roomKey. The relay never sees it. */
	roomKey?: string;
}

export interface RoomCloseOptions {
	profile?: string;
	ca?: string;
	relay?: string;
}

export interface RoomListOptions {
	profile?: string;
	fullIds?: boolean;
}

export async function roomCreateCommand(
	taskId: string,
	options: RoomCreateOptions,
): Promise<void> {
	const profileName = resolveProfileName(options.profile);
	const identity = loadIdentity(profileName);
	const topic = options.topic ?? "general";
	const name = options.name ?? `task:${taskId}:${topic}`;
	const participants = (options.participant ?? []).map((p) => toHexPubkey(p, "participant"));
	const ttlSeconds = options.ttl === undefined ? undefined : Number.parseInt(options.ttl, 10);
	if (ttlSeconds !== undefined && (!Number.isFinite(ttlSeconds) || ttlSeconds < 0)) {
		throw new AgxCliError(`--ttl "${options.ttl}" is not a non-negative number of seconds.`, {
			exitCode: EXIT.usage,
		});
	}

	const socket = await resolveRoomSocket(profileName, effectiveProfile(profileName));
	const { client, relayUrl } = await connectRoomRelay(profileName, identity.signer, { relay: options.relay, ca: options.ca, wsImpl: socket.wsImpl });
	try {
		const created = await createRoom(client, {
			name,
			channelType: options.channelType ?? "workflow",
			visibility: "private",
			ttlSeconds,
			participants,
		});
		if (!created.ok) {
			throw new AgxCliError(`The relay refused the room create: ${created.message || "no reason given"}`, {
				exitCode: EXIT.remote,
			});
		}

		// Staffing went out on the 9007's p tags; record who the room is for. A
		// separate `agx room staff` is the explicit per-participant path with the
		// relay's per-person report.
		const store = new RoomStore(profileDir(profileName));
		store.upsert({
			channelId: created.h,
			name,
			taskId,
			topic,
			requester: identity.publicKey,
			participants,
			taskState: null,
			relay: relayUrl,
		});
		store.flush();

		emitStdoutJson({ roomId: created.h, taskId, name, relay: relayUrl, event: created.eventId });
		say("");
		kv("room", created.h);
		kv("task", taskId);
		kv("name", name);
		kv("relay", relayUrl);
		kv("event", created.eventId.slice(0, 16));
		for (const participant of participants) {
			info(`participant added on create: ${toDisplayNpub(participant)}`);
		}
	} finally {
		client.close();
		await socket.stop();
	}
}

export async function roomStaffCommand(
	channelId: string,
	participants: string[],
	options: RoomStaffOptions,
): Promise<void> {
	const profileName = resolveProfileName(options.profile);
	const identity = loadIdentity(profileName);
	const hexes = participants.map((p) => toHexPubkey(p, "participant"));
	const store = new RoomStore(profileDir(profileName));
	const record = store.byChannel(channelId);
	if (!record) {
		throw unknownRoom(channelId);
	}

	const socket = await resolveRoomSocket(profileName, effectiveProfile(profileName));
	const { client } = await connectRoomRelay(profileName, identity.signer, { relay: options.relay, ca: options.ca, wsImpl: socket.wsImpl });
	try {
		const result = await staffRoom(client, {
			h: record.channelId,
			participants: hexes,
			role: options.role,
		});
		const added = [...result.report.added, ...result.report.updated, ...result.report.alreadyMember];
		for (const hex of added) {
			store.addParticipant(record.channelId, hex);
		}
		store.flush();

		emitStdoutJson({ roomId: record.channelId, ok: result.ok, report: result.report });
		renderStaffReport(result.report);
		if (!result.ok) {
			warn(`The relay refused the staff event: ${result.message}`);
		}
		for (const hex of added) {
			info(`in the room: ${toDisplayNpub(hex)}`);
		}
	} finally {
		client.close();
		await socket.stop();
	}
}

function renderStaffReport(report: StaffReport): void {
	for (const hex of report.added) {
		say(`  added: ${toDisplayNpub(hex)}`);
	}
	for (const hex of report.updated) {
		say(`  role updated: ${toDisplayNpub(hex)}`);
	}
	for (const hex of report.alreadyMember) {
		say(`  already a member: ${toDisplayNpub(hex)}`);
	}
	for (const rejection of report.rejected) {
		for (const hex of rejection.pubkeys) {
			warn(`rejected: ${toDisplayNpub(hex)} — ${rejection.reason}`);
		}
	}
}

export async function roomPostCommand(
	channelId: string,
	message: string,
	options: RoomPostOptions,
): Promise<void> {
	// The rule the room layer exists to enforce: no task envelope in a room.
	assertNotTaskEnvelope(message);
	const profileName = resolveProfileName(options.profile);
	const identity = loadIdentity(profileName);
	const store = new RoomStore(profileDir(profileName));
	let record = store.byChannel(channelId);
	if (!record) {
		// The relay is the authority on membership: a member who did not create
		// the room (an observer added by someone else) has no local mapping yet.
		// Adopt it — the post itself proves the membership.
		record = store.upsert({
			channelId,
			name: `room:${channelId.slice(0, 8)}`,
			taskId: "unbound",
			topic: null,
			requester: identity.publicKey,
			participants: [],
			taskState: null,
			relay: resolveRoomRelayUrl(options.relay, effectiveProfile(profileName)),
		});
		store.flush();
	}
	if (record.roomState === "archived") {
		throw new AgxCliError(`Room ${channelId} is archived; it is read-only.`, {
			exitCode: EXIT.remote,
			remediation: "Create a room for the new task: agx room create <taskId> --topic <topic>",
		});
	}

	const socket = await resolveRoomSocket(profileName, effectiveProfile(profileName));
	const { client } = await connectRoomRelay(profileName, identity.signer, { relay: options.relay, ca: options.ca, key: options.roomKey, room: record.channelId, wsImpl: socket.wsImpl });
	try {
		const posted = await postStatus(client, {
			h: record.channelId,
			text: message,
			status: options.status,
			// No `task` tag: the Buzz app's thread drops task-tagged kind-9s
			// (see RoomStatusReporter.line); correlation stays in the store.
		});
		if (!posted.ok) {
			throw new AgxCliError(`The relay refused the room post: ${posted.message || "no reason given"}`, {
				exitCode: EXIT.remote,
			});
		}
		emitStdoutJson({ roomId: record.channelId, eventId: posted.eventId, text: message });
		okLine(`posted to ${record.name}  ${posted.eventId.slice(0, 16)}`);
	} finally {
		client.close();
		await socket.stop();
	}
}

export async function roomCloseCommand(channelId: string, options: RoomCloseOptions): Promise<void> {
	const profileName = resolveProfileName(options.profile);
	const identity = loadIdentity(profileName);
	const store = new RoomStore(profileDir(profileName));
	const record = store.byChannel(channelId);
	if (!record) {
		throw unknownRoom(channelId);
	}

	const socket = await resolveRoomSocket(profileName, effectiveProfile(profileName));
	const { client } = await connectRoomRelay(profileName, identity.signer, { relay: options.relay, ca: options.ca, wsImpl: socket.wsImpl });
	try {
		// Archive, never delete: the room's history stays readable on the relay.
		const settled = await settleRoom(client, { h: record.channelId, archived: true });
		if (!settled.ok) {
			throw new AgxCliError(`The relay refused the archive: ${settled.message || "no reason given"}`, {
				exitCode: EXIT.remote,
			});
		}
		store.markArchived(record.channelId);
		store.flush();
		emitStdoutJson({ roomId: record.channelId, archived: true, event: settled.eventId });
		okLine(`room ${record.name} archived  ${settled.eventId.slice(0, 16)}`);
	} finally {
		client.close();
		await socket.stop();
	}
}

export function roomListCommand(options: RoomListOptions): void {
	const profileName = resolveProfileName(options.profile);
	const store = new RoomStore(profileDir(profileName));
	const rooms = store.list();
	json({ rooms });
	const rows = rooms.map((room) => [
		options.fullIds === true ? room.channelId : room.channelId.slice(0, 8),
		room.name,
		room.taskId,
		`${room.participants.length + 1}`,
		room.taskState ?? "—",
		room.roomState,
	]);
	table(rows, ["room", "name", "task", "members", "task", "room"]);
}

export interface RoomKeygenOptions {
	profile?: string;
}

/**
 * Generate a fresh AES-256 room key (BYO encryption, generated outside Buzz)
 * and print it once. The key is shared OUT-OF-BAND — an env var, a secret
 * store, or the agent harness config — with every member that must read the
 * room. It is never put in an agx message, task input or room post, nor
 * pasted into a chat, ticket or log. The one command that sends it is
 * `agx room share`, which seals it to the members you name over the encrypted
 * 1:1 transport. It is never sent to the relay: the relay operator relays
 * ciphertext and cannot read a sealed body. A human who needs visibility does
 * not get the key; an agent that holds it reports onward (Slack, email, a
 * ticket) as its output capabilities allow.
 */
export function roomKeygenCommand(_options: RoomKeygenOptions = {}): void {
	const key = encodeRoomKey(generateRoomKey());
	emitStdoutJson({ roomKey: key });
	say("");
	kv("room key", key);
	say("");
	say("Give this key only to the room's members, out-of-band. Each member sets it:");
	say("  export AGX_ROOM_KEY=<key>                # preferred: env / secret store");
	say("  agx config set roomKey <key>             # on-disk profile copy (plaintext)");
	say("Serve picks it up the same way; the relay operator never needs it.");
	// On stderr, and not with --json, so what a script reads from stdout (and
	// the JSON) stays exactly as it was. It never repeats the key.
	if (!isJsonMode()) {
		notice(
			"Never put this key in an agx message, task input or room post. Share it through a secret store, an environment variable or another out-of-band channel. The exception is `agx room share`, which seals the key to the members you name.",
		);
	}
}

export interface RoomAttestOptions {
	profile?: string;
	/** The owner profile (same AGX_HOME) whose membership backs this agent. */
	owner?: string;
	/** NIP-OA clauses, e.g. `kind=9` or `kind=9&created_at<1780000000`. */
	conditions?: string;
}

/**
 * Mint and store a NIP-OA owner attestation for THIS profile (docs/nips/
 * NIP-OA.md in the Buzz checkout): `--owner <profile>` signs `nostr:agent-auth:
 * <this pubkey>:<conditions>` and the credential is stored in this profile's
 * config. Every room relay connection this profile makes then carries the tag
 * on its NIP-42 AUTH event, so a relay's membership gate admits the agent
 * through its owner's membership — no per-agent admission at the relay;
 * `room staff` (room-level management) governs participation as usual.
 *
 * The attestation is a reusable PUBLIC credential: the owner's SECRET is used
 * only here, in memory, and never stored — the stored value carries the
 * owner's pubkey and the signature. Bounded lifetime BY DEFAULT: 24 h
 * (`created_at<…>`), because on Buzz the `kind=` clause does NOT narrow what
 * the relay admits — a grant is relay-level read/write for its whole window.
 * Pass `--conditions` to bound it differently; revoke by not re-minting.
 */
export function roomAttestCommand(options: RoomAttestOptions = {}): void {
	const profileName = resolveProfileName(options.profile);
	const ownerProfile = options.owner;
	if (!ownerProfile) {
		throw usageError(
			"--owner is required: the profile whose membership backs this agent.",
			"agx room attest --owner <ownerProfile> [--conditions 'kind=9&created_at<…']",
		);
	}
	const agentIdentity = loadIdentity(profileName);
	// The owner's SECRET is needed only to mint, in memory, and is never
	// stored or printed — the credential carries the owner's pubkey + signature.
	const ownerFile = loadIdentityFile(ownerProfile);
	if (ownerFile.publicKey === agentIdentity.publicKey) {
		throw usageError(
			`Profile "${profileName}" and owner "${ownerProfile}" are the same key.`,
			"NIP-OA forbids self-attestation: the owner must be a different profile (the relay member the agent belongs to).",
		);
	}
	// The DEFAULT is time-bounded (24 h): a `kind=9`-only grant is not narrower
	// on Buzz (the relay ignores `kind=` at admission and grants relay-level
	// read/write), so an unbounded attestation is open-ended relay access
	// through the owner's membership. `created_at<…>` is the real bound.
	const defaultConditions = `kind=9&created_at<${Math.floor(Date.now() / 1000) + 24 * 3600}`;
	const conditions = options.conditions ?? defaultConditions;
	const attestation = mintOwnerAttestation(agentIdentity.publicKey, ownerFile.secretKeyHex, conditions);
	updateProfile(profileName, { roomAttestation: attestation });
	emitStdoutJson({
		profile: profileName,
		agentNpub: agentIdentity.npub,
		ownerNpub: toNpub(ownerFile.publicKey),
		owner: attestation.owner,
		conditions: attestation.conditions,
		attestation: attestation.sig,
	});
	say("");
	kv("agent", `${profileName} (${agentIdentity.npub})`);
	kv("owner", `${ownerProfile} (${toNpub(ownerFile.publicKey)})`);
	// Only a `created_at<…>` clause bounds the grant — `kind=` alone does not
	// narrow it on Buzz, so without a `created_at<` there is NO expiry and
	// printing an epoch-zero date would hide that.
	const until = conditions.match(/created_at<(\d+)/)?.[1];
	kv(
		"conditions",
		until
			? `${conditions}  (expires: ${new Date(Number(until) * 1000).toISOString()})`
			: `${conditions}  (no created_at< bound — an open-ended grant; pass --conditions 'kind=9&created_at<…' to bound it)`,
	);
	say("");
	say("Stored in the profile's config; every room connection now presents it on its NIP-42 AUTH.");
	say("The relay admits this agent through the owner's membership — no per-agent relay admission.");
	say("NOTE: on Buzz, `kind=` does NOT narrow the grant — admission is relay-level read/write; `created_at<…>` is the real bound.");
	say("Re-mint to extend (same command); revoke by not re-minting — the attestation lapses when its window closes.");
}

function unknownRoom(channelId: string): AgxCliError {
	return new AgxCliError(`No room "${channelId}" in this profile's mapping.`, {
		exitCode: EXIT.generic,
		remediation: "List rooms with: agx room list\n  Create one with: agx room create <taskId> --topic <topic>",
	});
}

/** `agx request --room auto`: create a Buzz room for the task (staffed with
 * the peer) and record it in this profile's mapping. Local convenience on the
 * requesting side — the room id never travels in the task envelope; the peer
 * sees an ordinary room it was added to. */
export async function ensureTaskRoom(options: {
	profileName: string;
	peerHex: string;
	capability: string;
	relay?: string;
	ca?: string;
}): Promise<{ roomId: string; name: string; label: string }> {
	const identity = loadIdentity(options.profileName);
	const label = `${options.capability.replace(/[^a-zA-Z0-9-]+/g, "-").slice(0, 48)}-${Date.now().toString(36)}`;
	const name = `task:${label}:room`;
	const socket = await resolveRoomSocket(options.profileName, effectiveProfile(options.profileName));
	const { client, relayUrl } = await connectRoomRelay(options.profileName, identity.signer, {
		relay: options.relay,
		ca: options.ca,
		wsImpl: socket.wsImpl,
	});
	try {
		const created = await createRoom(client, {
			name,
			channelType: "workflow",
			visibility: "private",
			participants: [options.peerHex],
		});
		if (!created.ok) {
			throw new AgxCliError(`The relay refused the room create: ${created.message || "no reason given"}`, {
				exitCode: EXIT.remote,
			});
		}
		const store = new RoomStore(profileDir(options.profileName));
		store.upsert({
			channelId: created.h,
			name,
			taskId: label,
			topic: options.capability,
			requester: identity.publicKey,
			participants: [options.peerHex],
			taskState: null,
			relay: relayUrl,
		});
		store.flush();
		return { roomId: created.h, name, label };
	} finally {
		client.close();
		await socket.stop();
	}
}

function okLine(message: string): void {
	say(`✓ ${message}`);
}

// -------------------------------------------------------------- key sharing

/**
 * Per-room key material and the room's own member list: the keyring is per
 * meeting (one key per room id, `agx room receive` / `room rotate` keep it),
 * and the members the local mapping records are the ONLY peers a key may be
 * shared with — a deployment-wide key would let the other company on a shared
 * relay read every room, so the share narrows to exactly this room's people.
 */
export interface RoomShareOptions {
	profile?: string;
	/** Read the key from stdin (`printf %s "$KEY" | agx room share … --key-stdin`). */
	keyStdin?: boolean;
	verbose?: boolean;
}

/**
 * Deliver a room's key to named members over the encrypted 1:1 transport
 * (NIP-59 gift wrap: kind 1059 around a kind 3838 rumor). The Buzz relay
 * never sees the key; neither does any other relay — the key is NIP-44
 * encrypted to each member's pubkey inside the seal, and the wrap is signed
 * by a one-time key.
 *
 * Only the room's recorded members receive it: a recipient not on the member
 * list is refused loudly, with the reason named and no key mentioned. The key
 * itself is resolved from the profile's roomKeys for THIS room, then
 * AGX_ROOM_KEY, then the profile's roomKey — or read from stdin. It is never
 * accepted in argv (NOS-1: argv lands in shell history and the process list)
 * and never printed.
 */
export async function roomShareCommand(
	channelId: string,
	recipients: string[],
	options: RoomShareOptions,
): Promise<void> {
	const profileName = resolveProfileName(options.profile);
	const profile = effectiveProfile(profileName);
	const identity = loadIdentity(profileName);
	const key = await resolveRoomKeyTextFor(profileName, channelId, options.keyStdin === true, "room share");
	const store = new RoomStore(profileDir(profileName));
	const record = store.byChannel(channelId);
	if (!record) {
		throw unknownRoom(channelId);
	}
	// The room's member list is the allowlist: the requester and everyone the
	// mapping records. Anyone else is refused — named, with the reason.
	const allowlist = [...new Set([record.requester, ...record.participants])];
	const transport = await createTransport(profile, identity, makeLogger(options.verbose ?? false), { profileName });
	try {
		const result = await shareRoomKey({
			signer: identity.signer,
			room: record.channelId,
			key,
			recipients: recipients.map((r) => toHexPubkey(r, "recipient")),
			allowlist,
			publish: (wrap, recipientPubkey) => transport.publishGiftWrap(recipientPubkey, wrap),
		});
		emitStdoutJson({
			room: record.channelId,
			delivered: result.delivered.map((d) => ({ to: toDisplayNpub(d.pubkey), wrapId: d.wrapId })),
			refused: result.refused.map((r) => ({ to: r.pubkey ? toDisplayNpub(r.pubkey) : r.recipient, reason: r.reason })),
		});
		for (const d of result.delivered) {
			okLine(`key delivered to ${toDisplayNpub(d.pubkey)}  ${d.wrapId.slice(0, 16)} (gift-wrapped 1:1; no relay can read it)`);
		}
		for (const r of result.refused) {
			warn(`not sent to ${r.pubkey ? toDisplayNpub(r.pubkey) : r.recipient}: ${r.reason}`);
		}
		if (result.delivered.length === 0) {
			throw new AgxCliError("No member received the key.", {
				exitCode: EXIT.usage,
				remediation: "Add the members to the room first: agx room staff <roomId> <npub...>",
			});
		}
	} finally {
		await transport.stop().catch(() => undefined);
	}
}

export interface RoomRotateOptions {
	profile?: string;
	/** Read the NEW key from stdin; a fresh key is generated otherwise. */
	keyStdin?: boolean;
	verbose?: boolean;
}

/**
 * Rotation: a member left (or must lose read access), so the admin makes a
 * NEW key for the room and shares it with the members the admin NAMES. The
 * outgoing key is retained in the profile's keyring for DECRYPTION ONLY — old
 * sealed bodies stay readable here — while every new body is sealed under the
 * new key, which only the named members hold.
 *
 * The recipients must be named: the command does NOT default to the room's
 * recorded participant list, because that list cannot remove anyone — the
 * member being rotated out is still on it, and defaulting to it would hand
 * the new key to the one person it must not reach. (RoomStore only ever adds
 * participants.) A re-added member can be named explicitly; the member-list
 * check still refuses anyone not on the room's list.
 *
 * What a removed member can still read: everything sealed under the old key
 * BEFORE their removal — symmetric ciphertext already on the relay cannot be
 * un-seen retroactively. They read nothing sealed after the rotation, and the
 * relay never held either key.
 */
export async function roomRotateCommand(
	channelId: string,
	recipientsArg: string[],
	options: RoomRotateOptions,
): Promise<void> {
	const profileName = resolveProfileName(options.profile);
	const profile = effectiveProfile(profileName);
	const identity = loadIdentity(profileName);
	const store = new RoomStore(profileDir(profileName));
	const record = store.byChannel(channelId);
	if (!record) {
		throw unknownRoom(channelId);
	}
	// Rotation rotates an EXISTING key: the per-room entry first, then the
	// deployment-wide key (AGX_ROOM_KEY / the profile's roomKey) if the room
	// has no entry of its own yet — the single-key deployment rotating into
	// per-room keys.
	const oldKey = profile.roomKeys[channelId]
		?? (process.env.AGX_ROOM_KEY?.trim() || undefined)
		?? profile.roomKey
		?? undefined;
	if (!oldKey) {
		throw new AgxCliError(`No room key in the keyring for ${channelId}; nothing to rotate.`, {
			exitCode: EXIT.config,
			remediation: "Import one with: agx room receive   (or set it: agx config set roomKey <key>, then post once to arm the room)",
		});
	}
	const newKey = options.keyStdin === true
		? await readRoomKeyFromStdin("room rotate")
		: encodeRoomKey(generateRoomKey());
	// The recipients must be named BEFORE anything changes: the command does
	// not default to the recorded participants (RoomStore can add a member but
	// never remove one, so the member being rotated out is still on that list
	// — defaulting to it would re-share the new key with them).
	if (recipientsArg.length === 0) {
		throw usageError(
			`Name the members who keep access: agx room rotate ${channelId} <npub...>`,
			"The room's recorded participants are only ever added to, never removed, so they cannot stand in for the remaining members — the member being rotated out is still on that list.",
		);
	}
	const recipients: string[] = recipientsArg.map((r) => toHexPubkey(r, "recipient"));
	try {
		rememberSecret(newKey);
		// Retire the outgoing key for decryption, arm the new one for sealing —
		// one profile update, atomic to this command.
		const retired = { ...(profile.roomKeysRetired ?? {}) };
		retired[channelId] = [...new Set([...(retired[channelId] ?? []), oldKey])];
		updateProfile(profileName, {
			roomKeys: { ...profile.roomKeys, [channelId]: newKey },
			roomKeysRetired: retired,
		});
		// The named members get the new key over the 1:1 transport; anyone not
		// on the room's list is refused by name.
		const transport = await createTransport(profile, identity, makeLogger(options.verbose ?? false), { profileName });
		try {
			const result = await shareRoomKey({
				signer: identity.signer,
				room: record.channelId,
				key: newKey,
				recipients,
				allowlist: [...new Set([record.requester, ...record.participants])],
				publish: (wrap, recipientPubkey) => transport.publishGiftWrap(recipientPubkey, wrap),
			});
			for (const d of result.delivered) {
				okLine(`new key delivered to ${toDisplayNpub(d.pubkey)}  ${d.wrapId.slice(0, 16)}`);
			}
			for (const r of result.refused) {
				warn(`not sent to ${r.pubkey ? toDisplayNpub(r.pubkey) : r.recipient}: ${r.reason}`);
			}
			emitStdoutJson({
				room: record.channelId,
				rotated: true,
				delivered: result.delivered.map((d) => toDisplayNpub(d.pubkey)),
				refused: result.refused.map((r) => ({ to: r.pubkey ? toDisplayNpub(r.pubkey) : r.recipient, reason: r.reason })),
			});
		} finally {
			await transport.stop().catch(() => undefined);
		}
		okLine("room key rotated — new bodies seal under the new key; old bodies stay readable under the retired one");
		info("The removed member still reads everything sealed before their removal — that cannot be un-seen. Nothing sealed after it.");
	} finally {
		// The new key never prints; remember it for redaction either way.
	}
}

export interface RoomForgetOptions {
	profile?: string;
}

/**
 * Forget a room's key: the meeting ended (or this member lost access). The
 * keyring entry — the seal key AND every retired key — is dropped from the
 * profile. Local-only: the relay never held the key, and the room's sealed
 * history becomes unreadable here.
 */
export function roomForgetCommand(channelId: string, options: RoomForgetOptions): void {
	const profileName = resolveProfileName(options.profile);
	const profile = effectiveProfile(profileName);
	const had = channelId in (profile.roomKeys ?? {}) || channelId in (profile.roomKeysRetired ?? {});
	const roomKeys = { ...(profile.roomKeys ?? {}) };
	const roomKeysRetired = { ...(profile.roomKeysRetired ?? {}) };
	delete roomKeys[channelId];
	delete roomKeysRetired[channelId];
	updateProfile(profileName, { roomKeys, roomKeysRetired });
	emitStdoutJson({ room: channelId, forgotten: had });
	if (had) {
		okLine(`room ${channelId} forgotten — its key (and retired keys) are gone from this profile's keyring`);
	} else {
		info(`room ${channelId} held no key in this profile's keyring`);
	}
}

export interface RoomKeysOptions {
	profile?: string;
}

/** List the rooms this profile's keyring holds — room ids and retired-key
 * counts only. Key material is never printed (NOS-1). */
export function roomKeysListCommand(options: RoomKeysOptions): void {
	const profileName = resolveProfileName(options.profile);
	const profile = effectiveProfile(profileName);
	const roomKeys = profile.roomKeys ?? {};
	const roomKeysRetired = profile.roomKeysRetired ?? {};
	const rooms = [...new Set([...Object.keys(roomKeys), ...Object.keys(roomKeysRetired)])].sort();
	emitStdoutJson({ rooms: rooms.map((roomId) => ({ roomId, sealed: roomId in roomKeys, retired: roomKeysRetired[roomId]?.length ?? 0 })) });
	const rows = rooms.map((roomId) => [
		roomId.slice(0, 8),
		roomId in roomKeys ? "armed" : "retired only",
		String(roomKeysRetired[roomId]?.length ?? 0),
	]);
	table(rows, ["room", "seal key", "retired"]);
	say("");
	say("Key material is never printed. Share with: agx room share <roomId> <npub...>");
	say("Drop a meeting's key with: agx room forget <roomId>");
}

export interface RoomReceiveOptions {
	profile?: string;
	/** How long to poll the 1:1 inbox for key shares (seconds). */
	wait?: string;
	verbose?: boolean;
}

const DEFAULT_RECEIVE_WAIT_SEC = 20;

/**
 * Receive room keys: poll this profile's 1:1 inbox (the gift-wrap transport)
 * for a bounded window and import every key share that arrives from an
 * allowlisted peer into the per-room keyring.
 *
 * The receiving side accepts a share from THIS profile's allowlisted peers
 * who are the room's recorded key ADMIN (`agx identity allow <npub>` is the
 * outer boundary; the room's admin — recorded by the first accepted share or
 * the local room mapping — is the only one who may set a key): default-deny
 * holds for keys too — a share from anyone else is refused and dropped, never
 * stored, never echoed. Only room ids are printed; the keys land in the
 * profile's roomKeys and are remembered for redaction.
 */
export async function roomReceiveCommand(options: RoomReceiveOptions): Promise<void> {
	const profileName = resolveProfileName(options.profile);
	const profile = effectiveProfile(profileName);
	if (profile.relays.length === 0) {
		throw new AgxCliError("This profile has no relays configured for the 1:1 transport.", {
			exitCode: EXIT.config,
			remediation: "agx config set relays ws://127.0.0.1:7447",
		});
	}
	const identity = loadIdentity(profileName);
	const waitMs = parseReceiveWait(options.wait);
	const transport = await createTransport(profile, identity, makeLogger(options.verbose ?? false), { profileName });
	try {
		// Wraps are backdated up to two days (NIP-59), so the window must reach
		// that far behind now — the same lookback every inbox poll uses.
		const since = Math.floor(Date.now() / 1000) - MAX_WRAP_BACKDATE_SEC - 60;
		const { events } = await pollInbox({
			relays: profile.relays,
			pubkey: identity.publicKey,
			since,
			signer: identity.signer,
			ws: transport.webSocket,
		});
		const allowlist = profile.allow.map((p) => toHexPubkey(p, "allowlisted peer"));
		const seen = newSeenStore(profileName);
		const imported: { from: string; room: string }[] = [];
		const refused: { from: string; reason: string }[] = [];
		for (const event of events) {
			// One throwaway decrypt per wrap; a non-share wrap is simply not ours.
			const result = await receiveKeyShare({ signer: identity.signer, event, allowlist });
			if (result === null) {
				continue;
			}
			if (result.kind === "refused") {
				seen.record(event.id);
				refused.push({ from: toDisplayNpub(result.from ?? ""), reason: result.reason });
				continue;
			}
			const outcome = ingestKeyShare(
				{ from: result.from, room: result.room, key: encodeRoomKey(result.key), wrapId: event.id, at: result.at },
				{ profileName, allowlist, seen },
			);
			if (outcome.accepted === "imported") {
				imported.push({ from: toDisplayNpub(result.from), room: outcome.room });
			} else if (outcome.accepted === "refused") {
				refused.push({ from: toDisplayNpub(result.from), reason: outcome.reason ?? "refused" });
			}
		}
		seen.compact();
		emitStdoutJson({
			scanned: events.length,
			imported: imported.map((i) => i.room),
			refused,
		});
		for (const i of imported) {
			okLine(`key imported for room ${i.room} (from ${i.from}) — the room's bodies seal/open with it from now on`);
		}
		for (const r of refused) {
			warn(`dropped a key share from ${r.from}: ${r.reason}`);
		}
		if (imported.length === 0 && refused.length === 0) {
			info(`no key shares in the window (scanned ${events.length} gift wraps over ${Math.round(waitMs / 1000)}s of history)`);
		}
	} finally {
		await transport.stop().catch(() => undefined);
	}
}

function parseReceiveWait(value: string | undefined): number {
	if (value === undefined) {
		return DEFAULT_RECEIVE_WAIT_SEC * 1000;
	}
	const seconds = Number.parseInt(value, 10);
	if (!Number.isFinite(seconds) || seconds < 0) {
		throw usageError(`--wait "${value}" is not a non-negative number of seconds.`);
	}
	// The window is a history lookback (pollInbox pages backward); it is kept
	// for interface compatibility, not as a sleep — one poll pass is enough.
	return seconds * 1000;
}

/**
 * The key a share/rotation delivers, WITHOUT argv: the profile's per-room
 * keyring entry for THIS room first (what `room receive` / `room rotate`
 * wrote), then `AGX_ROOM_KEY`, then the profile's `roomKey` — or stdin when
 * `--key-stdin` is passed. Every resolved value is remembered for redaction
 * and never printed.
 */
async function resolveRoomKeyTextFor(
	profileName: string,
	channelId: string,
	keyStdin: boolean,
	command: string,
): Promise<string> {
	if (keyStdin) {
		return readRoomKeyFromStdin(command);
	}
	const profile = effectiveProfile(profileName);
	const sources: [string, string | null | undefined][] = [
		[`the profile's roomKeys entry for ${channelId}`, profile.roomKeys?.[channelId]],
		["AGX_ROOM_KEY", process.env.AGX_ROOM_KEY],
		["the profile's roomKey", profile.roomKey],
	];
	for (const [source, value] of sources) {
		if (value === undefined || value === null) {
			continue;
		}
		const text = value.trim();
		if (text === "") {
			continue; // an empty value falls through, as everywhere else
		}
		rememberSecret(text);
		return text;
	}
	throw usageError(
		`No room key to share for ${channelId}.`,
		`Resolve it from the per-room keyring (agx room receive), set AGX_ROOM_KEY, or pipe it in:\n    printf %s "$KEY" | agx ${command} ${channelId} <npub...> --key-stdin`,
	);
}

/** Read a key from stdin — never argv. A bad key fails here with a message
 * that quotes nothing. */
async function readRoomKeyFromStdin(command: string): Promise<string> {
	const text = (await readStdin()).trim();
	if (text === "") {
		throw usageError(
			`--key-stdin was passed but nothing arrived on stdin.`,
			`Pipe exactly the key, on one line:\n    printf %s "$KEY" | agx ${command} --key-stdin`,
		);
	}
	try {
		decodeRoomKey(text);
	} catch (error) {
		rememberSecret(text);
		throw usageError(
			"The value piped to --key-stdin is not a room encryption key.",
			`(${error instanceof Error ? error.message : String(error)})`,
		);
	}
	rememberSecret(text);
	return text;
}
