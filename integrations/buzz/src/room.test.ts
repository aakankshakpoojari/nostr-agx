import { toNpub } from "@nostr-agx/nostr";
import { finalizeEvent, getPublicKey, type Event, type EventTemplate } from "nostr-tools";
import { describe, expect, it, vi } from "vitest";
import type { BuzzClient, RelayOk } from "./client.js";
import {
	assertNotTaskEnvelope,
	createRoom,
	parseMembersReport,
	participantToHex,
	postStatus,
	readRoomHistory,
	settleRoom,
	staffRoom,
	toRoomMessage,
} from "./room.js";

const SECRET = new Uint8Array(32).fill(4);
const ME = getPublicKey(SECRET);

/** A recording stand-in for BuzzClient: room.ts needs publish/query/subscribe only. */
function fakeClient(okQueue: RelayOk[] = [], queryResult: Event[] = []) {
	const published: EventTemplate[] = [];
	const client = {
		publish: vi.fn(async (template: EventTemplate): Promise<RelayOk> => {
			published.push(template);
			return okQueue.length > 0
				? (okQueue.shift() as RelayOk)
				: { eventId: "evt", ok: true, message: "", tags: [] };
		}),
		query: vi.fn(async () => queryResult),
		subscribe: vi.fn(() => ({ id: "s", close: vi.fn() })),
	};
	return { client: client as unknown as BuzzClient, published, fns: client };
}

function ok(eventId: string, ok: boolean, message = "", tags: string[][] = []): RelayOk {
	return { eventId, ok, message, tags };
}

function roomEvent(overrides: Partial<Event>): Event {
	return finalizeEvent(
		{
			kind: 9,
			created_at: 100,
			tags: [["h", "room-1"]],
			content: "working: started",
			...overrides,
		},
		SECRET,
	);
}

describe("participantToHex", () => {
	it("accepts hex and npub and rejects anything else", () => {
		expect(participantToHex(ME)).toBe(ME);
		expect(participantToHex(toNpub(ME))).toBe(ME);
		expect(() => participantToHex("npub1notreal")).toThrow(/not a valid participant/);
	});
});

describe("createRoom", () => {
	it("publishes kind 9007 with h, name, channel_type, visibility and ttl", async () => {
		const { client, published } = fakeClient([ok("evt-1", true)]);
		const result = await createRoom(client, {
			h: "room-uuid-1",
			name: "task:t-1:invoice-review",
			ttlSeconds: 3600,
		});
		expect(result).toMatchObject({ ok: true, h: "room-uuid-1", eventId: "evt-1" });
		const template = published[0]!;
		expect(template.kind).toBe(9007);
		expect(template.tags).toEqual([
			["h", "room-uuid-1"],
			["name", "task:t-1:invoice-review"],
			["channel_type", "workflow"],
			["visibility", "private"],
			["ttl", "3600"],
		]);
	});

	it("defaults h to a fresh UUID and sends initial participants as hex p tags", async () => {
		const { client, published } = fakeClient([ok("evt-1", true)]);
		const result = await createRoom(client, {
			name: "task:t-2:demo",
			participants: [ME],
		});
		expect(result.h).toMatch(/^[0-9a-f-]{36}$/);
		const template = published[0]!;
		expect(template.tags).toContainEqual(["p", ME]);
		const hTag = template.tags.find((t) => t[0] === "h");
		expect(hTag?.[1]).toBe(result.h);
	});
});

describe("staffRoom", () => {
	it("publishes one kind 9000 with a p tag per participant and parses the members report", async () => {
		const other = "b".repeat(64);
		const third = "c".repeat(64);
		const message = `members: ${JSON.stringify({ added: [ME, other], rejected: [{ reason: "not admitted", pubkeys: [third] }] })}`;
		const { client, published } = fakeClient([ok("evt-2", true, message)]);
		const result = await staffRoom(client, { h: "room-1", participants: [ME, toNpub(other), third] });
		expect(published[0]!.kind).toBe(9000);
		const pTags = published[0]!.tags.filter((t) => t[0] === "p");
		expect(pTags).toHaveLength(3);
		expect(result.report.added).toEqual([ME, other]);
		expect(result.report.rejected).toEqual([{ reason: "not admitted", pubkeys: [third] }]);
	});

	it("surfaces a whole-event refusal (OK false, no report) as every participant rejected", async () => {
		const { client } = fakeClient([ok("evt-3", false, "restricted: not a member of the channel")]);
		const result = await staffRoom(client, { h: "room-1", participants: [ME] });
		expect(result.ok).toBe(false);
		expect(result.report.added).toEqual([]);
		expect(result.report.rejected).toHaveLength(1);
		expect(result.report.rejected[0]!.pubkeys).toEqual([ME]);
		expect(result.report.rejected[0]!.reason).toContain("restricted");
	});

	it("reads an empty OK message (Buzz keeps single-add replies empty) as an empty report", () => {
		const report = parseMembersReport("");
		expect(report).toEqual({ added: [], alreadyMember: [], updated: [], rejected: [] });
	});
});

describe("postStatus", () => {
	it("publishes kind 9 with the h tag and the optional status/task tags", async () => {
		const { client, published } = fakeClient([ok("evt-4", true)]);
		await postStatus(client, { h: "room-1", text: "working: review started", status: "working", taskId: "t-1" });
		const template = published[0]!;
		expect(template.kind).toBe(9);
		expect(template.content).toBe("working: review started");
		expect(template.tags).toEqual([["h", "room-1"], ["status", "working"], ["task", "t-1"]]);
	});

	it("refuses to publish a task envelope — payloads stay on the 1:1 transport", async () => {
		const { client, published, fns } = fakeClient();
		const request = JSON.stringify({ t: "req", taskId: "t-1", capability: "invoice.review", payload: { amount: 4200 } });
		await expect(postStatus(client, { h: "room-1", text: request })).rejects.toThrow(/task envelope/);
		const result = JSON.stringify({ t: "res", taskId: "t-1", status: "completed", output: { approved: true } });
		await expect(postStatus(client, { h: "room-1", text: result })).rejects.toThrow(/task envelope/);
		expect(fns.publish).not.toHaveBeenCalled();
		expect(published).toHaveLength(0);
	});

	it("assertNotTaskEnvelope passes coordination prose through", () => {
		expect(() => assertNotTaskEnvelope("handed to @npub1worker — waiting on their review")).not.toThrow();
		expect(() => assertNotTaskEnvelope('{"weather": "fine"}')).not.toThrow();
	});
});

describe("settleRoom", () => {
	it("archives via kind 9002 with archived=true, never a deletion", async () => {
		const { client, published } = fakeClient([ok("evt-5", true)]);
		await settleRoom(client, { h: "room-1" });
		const template = published[0]!;
		expect(template.kind).toBe(9002);
		expect(template.tags).toEqual([["h", "room-1"], ["archived", "true"]]);
	});
});

describe("readRoomHistory", () => {
	it("sorts the room's kind 9 messages oldest first", async () => {
		const e2 = roomEvent({ created_at: 200, id: "e2" });
		const e1 = roomEvent({ created_at: 100, id: "e1" });
		const { client } = fakeClient([], [e2, e1]);
		const history = await readRoomHistory(client, "room-1");
		expect(history.map((m) => m.createdAt)).toEqual([100, 200]);
		expect(history[0]).toMatchObject({ h: "room-1", status: null, content: "working: started" });
	});
});

describe("toRoomMessage", () => {
	it("extracts the h, status and task tags", () => {
		const event = roomEvent({ tags: [["h", "r"], ["status", "completed"], ["task", "t-9"]], content: "done" });
		const message = toRoomMessage(event);
		expect(message).toMatchObject({ h: "r", status: "completed", taskId: "t-9", content: "done" });
	});
});
