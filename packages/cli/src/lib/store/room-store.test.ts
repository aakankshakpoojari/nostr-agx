import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ROOMS_FILE, RoomStore } from "./room-store.js";

const dirs: string[] = [];

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "agx-room-store-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of dirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function record(overrides: Partial<Parameters<RoomStore["upsert"]>[0]> = {}) {
	return {
		channelId: overrides.channelId ?? "11111111-1111-1111-1111-111111111111",
		name: overrides.name ?? "task:t-1:demo",
		taskId: overrides.taskId ?? "t-1",
		topic: overrides.topic ?? "demo",
		requester: overrides.requester ?? "a".repeat(64),
		participants: overrides.participants ?? ["b".repeat(64)],
		taskState: overrides.taskState ?? null,
		relay: overrides.relay ?? "ws://localhost:3000",
	};
}

describe("RoomStore", () => {
	it("upserts by channel id and finds by channel and by task", () => {
		const store = new RoomStore(tempDir());
		store.upsert(record());
		store.upsert(record({ channelId: "22222222-2222-2222-2222-222222222222", taskId: "t-2", name: "task:t-2:demo", topic: "demo" }));

		expect(store.byChannel("11111111-1111-1111-1111-111111111111")?.taskId).toBe("t-1");
		expect(store.byTask("t-2")?.channelId).toBe("22222222-2222-2222-2222-222222222222");
		expect(store.list()).toHaveLength(2);
	});

	it("persists to rooms.jsonl and re-reads it in a new store", () => {
		const dir = tempDir();
		const store = new RoomStore(dir);
		store.upsert(record());
		store.flush();

		const raw = JSON.parse(readFileSync(join(dir, ROOMS_FILE), "utf8").split("\n")[0] as string) as {
			channelId: string;
			roomState: string;
			archivedAt: string | null;
		};
		expect(raw.channelId).toBe("11111111-1111-1111-1111-111111111111");
		expect(raw.roomState).toBe("active");
		expect(raw.archivedAt).toBeNull();

		const reopened = new RoomStore(dir);
		expect(reopened.byTask("t-1")?.participants).toEqual(["b".repeat(64)]);
	});

	it("mirrors task-state transitions, participants and archiving", () => {
		const store = new RoomStore(tempDir());
		store.upsert(record());

		expect(store.setTaskState("11111111-1111-1111-1111-111111111111", "working")).toBe(true);
		expect(store.byTask("t-1")?.taskState).toBe("working");
		// Same state again: no change.
		expect(store.setTaskState("11111111-1111-1111-1111-111111111111", "working")).toBe(false);

		expect(store.addParticipant("11111111-1111-1111-1111-111111111111", "c".repeat(64))).toBe(true);
		expect(store.addParticipant("11111111-1111-1111-1111-111111111111", "c".repeat(64))).toBe(false);

		expect(store.markArchived("11111111-1111-1111-1111-111111111111")).toBe(true);
		const archived = store.byTask("t-1");
		expect(archived?.roomState).toBe("archived");
		expect(archived?.archivedAt).not.toBeNull();
		// Rooms are never deleted — the record stays, only the state moves.
		expect(store.markArchived("11111111-1111-1111-1111-111111111111")).toBe(false);
		expect(store.list()).toHaveLength(1);
	});

	it("reports unknown channels as not found", () => {
		const store = new RoomStore(tempDir());
		store.upsert(record());
		store.flush();
		expect(store.byChannel("99999999-9999-9999-9999-999999999999")).toBeNull();
		expect(store.setTaskState("99999999-9999-9999-9999-999999999999", "working")).toBe(false);
		expect(store.markArchived("99999999-9999-9999-9999-999999999999")).toBe(false);
	});

	it("reload() absorbs another process's room without clobbering unflushed edits", () => {
		const dir = tempDir();
		const mine = new RoomStore(dir);
		mine.upsert(record({ channelId: "11111111-1111-1111-1111-111111111111", taskId: "t-1" }));

		// Another process (a one-shot command under serve's lock) writes its own room.
		const theirs = new RoomStore(dir);
		theirs.upsert(record({ channelId: "22222222-2222-2222-2222-222222222222", taskId: "t-2" }));
		theirs.flush();

		mine.reload();
		expect(mine.byTask("t-2")).not.toBeNull();
	});
});
