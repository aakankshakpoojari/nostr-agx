import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { writePrivateText } from "../paths.js";

/**
 * Task↔room mapping: which Buzz channel coordinates which task. One JSON record
 * per line in the profile directory (`rooms.jsonl`), the same single-writer
 * pattern as `MessageStore`: the caller holds the profile lock, changes stay in
 * memory until `flush()`, and the file is rewritten atomically.
 *
 * This is coordination state only — it never holds task payloads.
 */

export type RoomState = "active" | "archived";

/** AGX task states worth mirroring into the store (a subset of the core's). */
export type RoomTaskState =
	| "received"
	| "working"
	| "input-required"
	| "handed-off"
	| "completed"
	| "failed";

const roomRecordSchema = z.object({
	/** The Buzz channel id — the NIP-29 `h` tag (a UUID). */
	channelId: z.string().min(1),
	/** The room name, `task:<taskId>:<topic>`. */
	name: z.string().min(1),
	taskId: z.string().min(1),
	topic: z.string().nullable(),
	/** Hex pubkey of the profile that created the room. */
	requester: z.string().length(64),
	/** Hex pubkey participants (the worker, observers). */
	participants: z.array(z.string().length(64)).default([]),
	/** The task's last mirrored state; null until serve sees it. */
	taskState: z.enum(["received", "working", "input-required", "handed-off", "completed", "failed"]).nullable(),
	roomState: z.enum(["active", "archived"]).default("active"),
	/** The Buzz relay the room lives on. */
	relay: z.string().min(1),
	createdAt: z.string(),
	updatedAt: z.string(),
	archivedAt: z.string().nullable().default(null),
});

export type RoomRecord = z.infer<typeof roomRecordSchema>;

export const ROOMS_FILE = "rooms.jsonl";

/** Parse one line, dropping torn lines. */
function readRecords(path: string): RoomRecord[] {
	if (!existsSync(path)) {
		return [];
	}
	const records: RoomRecord[] = [];
	for (const line of readFileSync(path, "utf8").split("\n")) {
		if (line.trim() === "") {
			continue;
		}
		try {
			const parsed = roomRecordSchema.safeParse(JSON.parse(line));
			if (parsed.success) {
				records.push(parsed.data);
			}
		} catch {
			// A torn or hand-edited line is dropped; the next flush rewrites clean.
		}
	}
	return records;
}

export class RoomStore {
	private readonly path: string;
	private records: RoomRecord[];
	private dirty = false;

	constructor(
		private readonly dir: string,
		private readonly now: () => Date = () => new Date(),
	) {
		this.path = join(dir, ROOMS_FILE);
		this.records = readRecords(this.path);
	}

	/** Insert or update by channelId. Returns the stored record. */
	upsert(record: Omit<RoomRecord, "createdAt" | "updatedAt" | "archivedAt" | "roomState"> & Partial<Pick<RoomRecord, "roomState">>): RoomRecord {
		const existing = this.records.find((r) => r.channelId === record.channelId);
		const stamp = this.now().toISOString();
		if (existing) {
			Object.assign(existing, record, { updatedAt: stamp });
			this.dirty = true;
			return existing;
		}
		const stored: RoomRecord = roomRecordSchema.parse({
			...record,
			roomState: record.roomState ?? "active",
			createdAt: stamp,
			updatedAt: stamp,
			archivedAt: null,
		});
		this.records.push(stored);
		this.dirty = true;
		return stored;
	}

	byChannel(channelId: string): RoomRecord | null {
		return this.records.find((r) => r.channelId === channelId) ?? null;
	}

	byTask(taskId: string): RoomRecord | null {
		return this.records.find((r) => r.taskId === taskId) ?? null;
	}

	list(): RoomRecord[] {
		// Newest room first.
		return [...this.records].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
	}

	/** Record a task-state transition mirrored into the room. */
	setTaskState(channelId: string, taskState: RoomTaskState): boolean {
		const record = this.byChannel(channelId);
		if (!record || record.taskState === taskState) {
			return false;
		}
		record.taskState = taskState;
		record.updatedAt = this.now().toISOString();
		this.dirty = true;
		return true;
	}

	/** Add a participant if missing. Returns whether anything changed. */
	addParticipant(channelId: string, pubkey: string): boolean {
		const record = this.byChannel(channelId);
		if (!record || record.participants.includes(pubkey)) {
			return false;
		}
		record.participants.push(pubkey);
		record.updatedAt = this.now().toISOString();
		this.dirty = true;
		return true;
	}

	/** Archive (rooms are never deleted). Returns false when already archived. */
	markArchived(channelId: string): boolean {
		const record = this.byChannel(channelId);
		if (!record || record.roomState === "archived") {
			return false;
		}
		record.roomState = "archived";
		record.archivedAt = this.now().toISOString();
		record.updatedAt = record.archivedAt;
		this.dirty = true;
		return true;
	}

	/** Absorb another process's writes (e.g. `room create` while `serve` holds
	 * the lock) by re-reading the file. In-memory edits are kept. */
	reload(): void {
		const fresh = readRecords(this.path);
		for (const record of fresh) {
			const known = this.records.find((r) => r.channelId === record.channelId);
			if (known && this.dirty) {
				continue;
			}
			if (!known) {
				this.records.push(record);
			}
		}
	}

	/** Rewrite the file atomically. A quiet run writes nothing. */
	flush(): void {
		if (!this.dirty) {
			return;
		}
		writePrivateText(this.path, this.records.map((record) => JSON.stringify(record)).join("\n") + "\n");
		this.dirty = false;
	}
}
