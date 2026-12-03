import {
	assertNotTaskEnvelope,
	createRoom,
	postStatus,
	settleRoom,
	staffRoom,
	type StaffReport,
} from "@nostr-agx/buzz";
import { resolveProfileName } from "../lib/config.js";
import { AgxCliError, EXIT } from "../lib/errors.js";
import { loadIdentity } from "../lib/identity.js";
import { connectRoomRelay, resolveRoomRelayUrl, resolveRoomSocket } from "../lib/room-relay.js";
import { emitStdoutJson, info, json, kv, say, table, warn } from "../lib/output.js";
import { profileDir } from "../lib/paths.js";
import { effectiveProfile } from "../lib/config.js";
import { toDisplayNpub, toHexPubkey } from "../lib/peer.js";
import { RoomStore } from "../lib/store/room-store.js";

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
	const { client } = await connectRoomRelay(profileName, identity.signer, { relay: options.relay, ca: options.ca, wsImpl: socket.wsImpl });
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
