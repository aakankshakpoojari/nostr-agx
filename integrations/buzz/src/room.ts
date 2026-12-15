import type { AgxLogger } from "@nostr-agx/core";
import { normalizePubkey } from "@nostr-agx/nostr";
import { type Event, type EventTemplate } from "nostr-tools";
import { randomUUID } from "node:crypto";
import { isEncryptedRoomText, type RoomCipher } from "./cipher.js";
import type { BuzzClient } from "./client.js";

/**
 * NIP-29 room lifecycle over a Buzz relay.
 *
 * Rooms carry COORDINATION only. A room message must never carry a task
 * envelope — task payloads (request/result/receipts) stay on AGX's existing 1:1
 * transport. Everything here is standard NIP-29; Buzz is used unmodified:
 *
 * - kind 9007 create group        (`h` = new UUID, `name` = task:<taskId>:<topic>,
 *                                  `channel_type` = workflow, `visibility` = private,
 *                                  optional `ttl` seconds)
 * - kind 9000 put user (staff)    (one `p` tag per participant; the relay's OK
 *                                  message carries `members: {…}` JSON with
 *                                  added/updated/already_member/rejected)
 * - kind 9 chat message (status)  (`#h` required)
 * - kind 9002 edit metadata       (`archived` = "true" settles the room; rooms
 *                                  are archived, never deleted)
 * - kind 9021 join request        (a participant may also join unprompted)
 *
 * Kinds the relay emits that clients read: kind 39000 (group metadata discovery,
 * written relay-side) and kind 9000-adjacent membership notices.
 *
 * Client-side encryption (BYO key): a client built with a `roomCipher` seals
 * every kind:9 body BEFORE publish and opens inbound ones. The relay — and its
 * operator — only ever relay ciphertext; the key never travels. Bodies that
 * will not open (no key configured, a key that does not match) are delivered
 * as received with `undecryptable` set, never dropped.
 */

/** Kind 9007 — create group. */
export const ROOM_CREATE_KIND = 9007;
/** Kind 9000 — put user (add/staff participants). */
export const ROOM_PUT_USER_KIND = 9000;
/** Kind 9001 — remove user. */
export const ROOM_REMOVE_USER_KIND = 9001;
/** Kind 9002 — edit metadata (archive via `archived` = "true"). */
export const ROOM_EDIT_METADATA_KIND = 9002;
/** Kind 9021 — join request. */
export const ROOM_JOIN_KIND = 9021;
/** Kind 9 — chat message (the room's coordination/status traffic). */
export const ROOM_CHAT_KIND = 9;
/** Kind 39000 — relay-written group metadata discovery event. */
export const ROOM_DISCOVERY_KIND = 39000;

/** A kind:9 status message as delivered by a subscription or a query. */
export interface RoomMessage {
	eventId: string;
	/** Hex pubkey of the author. */
	pubkey: string;
	content: string;
	/** The room's `h` id. */
	h: string;
	/** Sender-declared status word ("working", "completed", …), when tagged. */
	status: string | null;
	/** Sender-declared task id, when tagged. */
	taskId: string | null;
	/** Addressed recipient (hex pubkey), when tagged — an agent-to-agent line. */
	to: string | null;
	createdAt: number;
	/** The body was sealed — whether or not THIS client could open
	 * it. Plaintext bodies carry `false`; this lets a keyed receiver tell a
	 * sealed line from a plaintext one (`undecryptable` covers only the
	 * "sealed but will not open" case). */
	sealed?: boolean;
	/** The body was sealed and this client could not open it — no key is
	 * configured, a key that does not match, or an event envelope that does
	 * not match the ciphertext's binding. `content` is the ciphertext as received;
	 * the message is never dropped. */
	undecryptable?: boolean;
}

/** What a kind:9000's OK reported per participant (Buzz's `members:` JSON). */
export interface StaffReport {
	/** Hex pubkeys the relay added. */
	added: string[];
	/** Hex pubkeys that were already members at the requested role. */
	alreadyMember: string[];
	/** Hex pubkeys whose role changed. */
	updated: string[];
	/** Each refusal the relay reported, with its reason. */
	rejected: { reason: string; pubkeys: string[] }[];
}

export interface CreateRoomParams {
	/** The room's `h` tag — the channel id. A fresh UUID by default. */
	h?: string;
	/** Room name. The CLI builds `task:<taskId>:<topic>`. */
	name: string;
	/** Buzz channel type (validated relay-side). Defaults to `workflow`. */
	channelType?: string;
	/** Defaults to `private`. */
	visibility?: "public" | "private";
	/** Ephemeral channel ttl in seconds; ≈ task timeout + grace when set. */
	ttlSeconds?: number;
	/** One-line description (`about` tag). */
	about?: string;
	/** Initial participants as npubs or hex (sent as `p` tags on the 9007). */
	participants?: string[];
}

export interface CreateRoomResult {
	ok: boolean;
	/** The room's `h`/channel id. */
	h: string;
	/** The kind:9007 event id. */
	eventId: string;
	message: string;
}

export interface StaffRoomParams {
	h: string;
	/** Participants as npubs or hex; one `p` tag each on one kind:9000. */
	participants: string[];
	/** NIP-29 role for every participant (Buzz: owner/moderator/member/agent…). */
	role?: string;
}

export interface StaffRoomResult {
	ok: boolean;
	eventId: string;
	message: string;
	/** The relay's per-participant report, parsed from the OK's `members:` JSON. */
	report: StaffReport;
}

export interface PostStatusParams {
	h: string;
	/** The coordination line. MUST NOT be (or contain) a task envelope. */
	text: string;
	/** Machine-readable status word, tagged as `status`. */
	status?: string;
	/** Machine-readable task id, tagged as `task`. */
	taskId?: string;
	/**
	 * Addressed recipient (npub or hex), tagged as `to`. Use this for an
	 * agent-to-agent coordination line: a listener reacts only to lines addressed
	 * to it, so one agent's reply does not make every other agent answer.
	 */
	to?: string;
}

export interface SettleRoomParams {
	h: string;
	/** Archive (default) — rooms are never deleted. */
	archived?: boolean;
}

/** A participant list entry, from the room's members query. */
export interface RoomMember {
	pubkey: string;
	role: string | null;
}

// ------------------------------------------------------------------ guards

/**
 * The invariant that keeps payloads point-to-point: a task envelope (request,
 * result, cancel, input) must never travel as a room message. Room posts go
 * through here so a caller that hands the wrong string fails loudly.
 */
export function assertNotTaskEnvelope(text: string): void {
	const trimmed = text.trimStart();
	if (trimmed.startsWith("{")) {
		try {
			const parsed: unknown = JSON.parse(trimmed);
			if (
				parsed &&
				typeof parsed === "object" &&
				"t" in parsed &&
				typeof (parsed as { t: unknown }).t === "string" &&
				["req", "res", "cancel", "input"].includes((parsed as { t: string }).t)
			) {
				throw new Error(
					"refusing to post a task envelope to a room: task payloads travel the 1:1 transport only",
				);
			}
		} catch (error) {
			if (error instanceof Error && error.message.startsWith("refusing to post")) {
				throw error;
			}
			// Not JSON after all — a plain message that starts with `{`. Fine.
		}
	}
}

// ------------------------------------------------------------------- seals

/**
 * The v2 seal's additional authenticated data: the event envelope the
 * ciphertext must belong to. The room's `h`, the kind, the AUTHOR's pubkey and
 * the `to`/`status` tags are all bound — a member who copies a sealed body
 * into a fresh event signed with their own key (different author, different
 * `to`, any later time) produces a body that will not open: it arrives
 * `undecryptable` instead of acting as the original author's words.
 *
 * The separator is a control character that cannot appear in a pubkey or a
 * status word, so the fields cannot run together.
 */
export function roomSealAad(envelope: {
	h: string;
	kind: number;
	/** Hex pubkey of the event's author. */
	pubkey: string;
	to?: string | null;
	status?: string | null;
}): string {
	return [envelope.h, String(envelope.kind), envelope.pubkey, envelope.to ?? "", envelope.status ?? ""].join(
		"\u001f",
	);
}

/** The seal AAD for a kind:9 event as received — the same envelope
 * {@link postStatus} bound at seal time, rebuilt from the event's own tags. */
function eventSealAad(event: Event): string {
	const tagValue = (name: string): string | null =>
		event.tags.find((t) => t[0] === name && typeof t[1] === "string")?.[1] ?? null;
	return roomSealAad({
		h: tagValue("h") ?? "",
		kind: event.kind,
		pubkey: event.pubkey,
		to: tagValue("to"),
		status: tagValue("status"),
	});
}

// ----------------------------------------------------------------- parsing

/**
 * Parse the relay's kind:9000 OK message — `members: {"added": ["hex…"],
 * "rejected": [{"reason": "…", "pubkeys": ["hex…"]}]}` — tolerantly: an empty
 * message (Buzz keeps single-add replies empty) parses as an empty report.
 */
export function parseMembersReport(message: string): StaffReport {
	const report: StaffReport = { added: [], alreadyMember: [], updated: [], rejected: [] };
	const marker = message.indexOf("members:");
	if (marker === -1) {
		return report;
	}
	const jsonStart = message.indexOf("{", marker);
	if (jsonStart === -1) {
		return report;
	}
	// Find the matching closing brace; the message ends with the JSON.
	const json = message.slice(jsonStart);
	let parsed: unknown;
	try {
		parsed = JSON.parse(json);
	} catch {
		return report;
	}
	if (!parsed || typeof parsed !== "object") {
		return report;
	}
	const record = parsed as Record<string, unknown>;
	const hexes = (value: unknown): string[] =>
		Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
	report.added = hexes(record.added);
	report.updated = hexes(record.updated);
	report.alreadyMember = hexes(record.already_member);
	if (Array.isArray(record.rejected)) {
		for (const entry of record.rejected) {
			if (entry && typeof entry === "object") {
				const e = entry as Record<string, unknown>;
				const pubkeys = hexes(e.pubkeys);
				if (pubkeys.length > 0) {
					report.rejected.push({
						reason: typeof e.reason === "string" ? e.reason : "rejected",
						pubkeys,
					});
				}
			}
		}
	}
	return report;
}

/** Reduce a kind:9 event to a {@link RoomMessage}, opening a sealed body when
 * a cipher is given. The seal binds the event envelope as AAD (see
 * {@link roomSealAad}), so a body moved to another room, re-signed by another
 * key, or re-tagged fails its unseal and arrives `undecryptable` instead of
 * misleading. */
export function toRoomMessage(event: Event, cipher?: RoomCipher): RoomMessage {
	const tagValue = (name: string): string | null =>
		event.tags.find((t) => t[0] === name && typeof t[1] === "string")?.[1] ?? null;
	const message: RoomMessage = {
		eventId: event.id,
		pubkey: event.pubkey,
		content: event.content,
		h: tagValue("h") ?? "",
		status: tagValue("status"),
		taskId: tagValue("task"),
		to: tagValue("to"),
		createdAt: event.created_at,
	};
	return openRoomMessage(message, event, cipher);
}

/** Open {@link message}'s body when it is sealed: a matching cipher decrypts
 * it; no cipher (or a mismatched one) leaves the ciphertext standing with
 * `undecryptable` set. A plaintext body is returned untouched with
 * `sealed: false` — rooms may mix encrypted and plain senders while they
 * migrate, and a keyed receiver can tell the two apart. */
function openRoomMessage(message: RoomMessage, event: Event, cipher?: RoomCipher): RoomMessage {
	if (!isEncryptedRoomText(message.content)) {
		return { ...message, sealed: false };
	}
	if (!cipher) {
		return { ...message, sealed: true, undecryptable: true };
	}
	// The seal binds the whole event envelope — never fall back to a looser
	// binding, or the binding would be worth nothing.
	const aad = eventSealAad(event);
	try {
		return { ...message, sealed: true, content: cipher.decrypt(message.content, aad) };
	} catch {
		return { ...message, sealed: true, undecryptable: true };
	}
}

// -------------------------------------------------------------- lifecycle

/** Tags every group-scoped event carries: the `h` tag names the room. */
function hTags(h: string): string[][] {
	return [["h", h]];
}

/**
 * Create a room: publish kind 9007 and resolve with the relay's OK. The `h`
 * defaults to a fresh UUID (the channel id every later event reuses).
 */
export async function createRoom(
	client: BuzzClient,
	params: CreateRoomParams,
): Promise<CreateRoomResult> {
	const h = params.h ?? randomUUID();
	const tags: string[][] = [
		...hTags(h),
		["name", params.name],
		["channel_type", params.channelType ?? "workflow"],
		["visibility", params.visibility ?? "private"],
	];
	if (params.about !== undefined) {
		tags.push(["about", params.about]);
	}
	if (params.ttlSeconds !== undefined && Number.isFinite(params.ttlSeconds)) {
		tags.push(["ttl", String(Math.max(0, Math.floor(params.ttlSeconds)))]);
	}
	// Initial participants ride the 9007 as `p` tags (hex pubkeys); the relay
	// adds them in the create transaction.
	for (const participant of params.participants ?? []) {
		tags.push(["p", participantToHex(participant)]);
	}
	const template: EventTemplate = { kind: ROOM_CREATE_KIND, created_at: nowSec(), tags, content: "" };
	const ok = await client.publish(template);
	return { ok: ok.ok, h, eventId: ok.eventId, message: ok.message };
}

/**
 * Add participants: one kind 9000, one `p` tag per participant. Resolves with
 * the relay's per-participant report parsed from the OK's `members:` JSON —
 * Buzz reports each person as added / updated / already_member / rejected.
 */
export async function staffRoom(
	client: BuzzClient,
	params: StaffRoomParams,
): Promise<StaffRoomResult> {
	if (params.participants.length === 0) {
		throw new Error("staffRoom needs at least one participant");
	}
	const tags: string[][] = [...hTags(params.h)];
	for (const participant of params.participants) {
		const hex = participantToHex(participant);
		tags.push(params.role ? ["p", hex, "", params.role] : ["p", hex]);
	}
	const template: EventTemplate = { kind: ROOM_PUT_USER_KIND, created_at: nowSec(), tags, content: "" };
	const ok = await client.publish(template);
	let report = parseMembersReport(ok.message);
	if (!ok.ok) {
		// Buzz refuses the whole event with the single reason when ONE person is
		// named and refused, and with the report text when several are. Surface
		// the refusal against the participants either way.
		if (report.added.length === 0 && report.rejected.length === 0) {
			report = {
				added: [],
				updated: [],
				alreadyMember: [],
				rejected: [{ reason: ok.message || "refused", pubkeys: params.participants.map((p) => participantToHex(p)) }],
			};
		}
	}
	return { ok: ok.ok, eventId: ok.eventId, message: ok.message, report };
}

/**
 * Post a coordination/status message (kind 9, `#h` required). The text must
 * never be a task envelope — see {@link assertNotTaskEnvelope}. When the
 * client carries a {@link RoomCipher}, the body is sealed client-side before
 * publish: the relay relays ciphertext and the envelope (room id, kind,
 * author pubkey, `to`, `status` — {@link roomSealAad}) rides as AAD, so the
 * operator learns that something was said, never what, and a member cannot
 * re-post the body under their own authorship or tags.
 */
export async function postStatus(
	client: BuzzClient,
	params: PostStatusParams,
): Promise<{ ok: boolean; eventId: string; message: string }> {
	assertNotTaskEnvelope(params.text);
	const tags: string[][] = [...hTags(params.h)];
	if (params.status !== undefined) {
		tags.push(["status", params.status]);
	}
	if (params.taskId !== undefined) {
		tags.push(["task", params.taskId]);
	}
	const toHex = params.to !== undefined ? participantToHex(params.to) : undefined;
	if (toHex !== undefined) {
		tags.push(["to", toHex]);
	}
	let content = params.text;
	if (client.roomCipher) {
		// The v2 seal binds the author's pubkey: a client built without one
		// cannot produce a body any reader can attribute — fail at post time,
		// never silently weaker.
		if (!client.pubkey) {
			throw new Error(
				"sealed rooms bind the sender's pubkey to every body: build this BuzzClient with `pubkey` (the signer's hex pubkey)",
			);
		}
		content = client.roomCipher.encrypt(
			params.text,
			roomSealAad({ h: params.h, kind: ROOM_CHAT_KIND, pubkey: client.pubkey, to: toHex, status: params.status ?? null }),
		);
	}
	const template: EventTemplate = {
		kind: ROOM_CHAT_KIND,
		created_at: nowSec(),
		tags,
		content,
	};
	const ok = await client.publish(template);
	return { ok: ok.ok, eventId: ok.eventId, message: ok.message };
}

/**
 * Settle a room: kind 9002 with `archived` = "true" (default). Rooms are
 * archived, never deleted — history stays readable, new writes are refused.
 */
export async function settleRoom(
	client: BuzzClient,
	params: SettleRoomParams,
): Promise<{ ok: boolean; eventId: string; message: string }> {
	const archived = params.archived !== false;
	const template: EventTemplate = {
		kind: ROOM_EDIT_METADATA_KIND,
		created_at: nowSec(),
		tags: [...hTags(params.h), ["archived", archived ? "true" : "false"]],
		content: "",
	};
	const ok = await client.publish(template);
	return { ok: ok.ok, eventId: ok.eventId, message: ok.message };
}

/**
 * Subscribe to a room's live events: a `#h`-scoped REQ over the room kinds.
 * Returns the subscription; close it when done.
 */
export function subscribeRoom(
	client: BuzzClient,
	params: {
		h: string;
		onMessage: (message: RoomMessage) => void | Promise<void>;
		onClosed?: (reason: string) => void;
		/** The relay has sent what it had stored; what follows is new. */
		onEose?: () => void;
	},
): { id: string; close(): void } {
	const sub = client.subscribe(
		{ kinds: [ROOM_CHAT_KIND], "#h": [params.h] },
		{
			onevent: (event) => {
				void params.onMessage(toRoomMessage(event, client.roomCipher));
			},
			onclosed: params.onClosed,
			oneose: params.onEose,
		},
	);
	return sub;
}

/**
 * Read a room's stored status messages (kind 9, `#h`-scoped), oldest first.
 * Sealed bodies open under the client's cipher, the same as live ones.
 */
export async function readRoomHistory(client: BuzzClient, h: string): Promise<RoomMessage[]> {
	const events = await client.query({ kinds: [ROOM_CHAT_KIND], "#h": [h], limit: 500 });
	return events
		.map((event) => toRoomMessage(event, client.roomCipher))
		.sort((a, b) => a.createdAt - b.createdAt || a.eventId.localeCompare(b.eventId));
}

/**
 * Read a room's current members via a kind 39002 (members) query, falling back
 * to an empty list when the relay exposes none (private rooms may not).
 */
export async function readRoomMembers(client: BuzzClient, h: string): Promise<RoomMember[]> {
	const events = await client.query({ kinds: [39002], "#h": [h], limit: 1 });
	const latest = events.sort((a, b) => b.created_at - a.created_at)[0];
	if (!latest) {
		return [];
	}
	const members: RoomMember[] = [];
	for (const tag of latest.tags) {
		if (tag[0] === "p" && typeof tag[1] === "string") {
			members.push({ pubkey: tag[1], role: typeof tag[3] === "string" ? tag[3] : null });
		}
	}
	return members;
}

function nowSec(): number {
	return Math.floor(Date.now() / 1000);
}

/** Accept an `npub1…` or hex participant and normalize it to the hex pubkey the
 * NIP-29 `p` tags carry. Throws on anything else, so a typo never silently
 * narrows the room. */
export function participantToHex(participant: string): string {
	const hex = normalizePubkey(participant);
	if (!hex) {
		throw new Error(`"${participant}" is not a valid participant — expected an npub1… or a 64-character hex pubkey.`);
	}
	return hex;
}
