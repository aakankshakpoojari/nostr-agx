import { toNpub } from "@nostr-agx/nostr";
import { finalizeEvent, getPublicKey, type Event, type EventTemplate } from "nostr-tools";
import { describe, expect, it, vi } from "vitest";
import type { BuzzClient, RelayOk } from "./client.js";
import { aesRoomCipher, decodeRoomKey, encodeRoomKey, generateRoomKey, ROOM_SEAL_PREFIX, type RoomCipher } from "./cipher.js";
import {
	assertNotTaskEnvelope,
	createRoom,
	parseMembersReport,
	participantToHex,
	postStatus,
	readRoomHistory,
	roomSealAad,
	settleRoom,
	staffRoom,
	toRoomMessage,
} from "./room.js";

const SECRET = new Uint8Array(32).fill(4);
const ME = getPublicKey(SECRET);

/** A recording stand-in for BuzzClient: room.ts needs publish/query/subscribe only. */
function fakeClient(okQueue: RelayOk[] = [], queryResult: Event[] = [], roomCipher?: RoomCipher, pubkey?: string) {
	const published: EventTemplate[] = [];
	const client = {
		roomCipher,
		pubkey,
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

describe("client-side room encryption (BYO key)", () => {
	const KEY = decodeRoomKey(encodeRoomKey(generateRoomKey()));
	const cipher = aesRoomCipher(KEY);
	const keyless = decodeRoomKey(encodeRoomKey(generateRoomKey())); // a member with the WRONG key
	const STRANGER_SECRET = generateRoomKey(); // a member with NO key, posting plaintext
	const STRANGER = getPublicKey(STRANGER_SECRET);

	/** Seal a body for a given event the way postStatus does: the envelope
	 * (h, kind, author, to, status) rides as AAD. Used to build relay-held
	 * fixtures for the receive path. */
	function sealFor(cipher: RoomCipher, text: string, event: { tags: string[][]; kind: number; pubkey: string }): string {
		const tag = (name: string): string | null => event.tags.find((t) => t[0] === name)?.[1] ?? null;
		return cipher.encrypt(
			text,
			roomSealAad({ h: tag("h") ?? "", kind: event.kind, pubkey: event.pubkey, to: tag("to"), status: tag("status") }),
		);
	}

	/** A sealed event as the relay would hold it: content already ciphertext. */
	function sealedEvent(content: string, h = "room-1"): Event {
		return finalizeEvent({ kind: 9, created_at: 100, tags: [["h", h]], content }, SECRET);
	}

	it("postStatus seals the body before publish; tags stay plaintext for the relay's routing", async () => {
		const { client, published } = fakeClient([ok("evt-e1", true)], [], cipher, ME);
		await postStatus(client, { h: "room-1", text: "Alice: handoff accepted", status: "working" });
		const template = published[0]!;
		expect(template.content.startsWith(ROOM_SEAL_PREFIX)).toBe(true);
		expect(template.content).not.toContain("Alice");
		expect(template.content).not.toContain("handoff");
		// Routing metadata is deliberately NOT hidden — Buzz must still run the room.
		expect(template.tags).toEqual([["h", "room-1"], ["status", "working"]]);
	});

	it("postStatus refuses to seal without the client's pubkey — the v2 seal binds authorship", async () => {
		const { client, published } = fakeClient([ok("evt-e1b", true)], [], cipher);
		await expect(postStatus(client, { h: "room-1", text: "no pubkey on the client" })).rejects.toThrow(
			/pubkey/,
		);
		expect(published).toHaveLength(0);
	});

	it("postStatus leaves plaintext alone when no cipher is configured", async () => {
		const { client, published } = fakeClient([ok("evt-e2", true)]);
		await postStatus(client, { h: "room-1", text: "plain coordination" });
		expect(published[0]!.content).toBe("plain coordination");
	});

	it("the relay cannot read a sealed body, a member can", () => {
		const event = finalizeEvent({ kind: 9, created_at: 100, tags: [["h", "room-1"]], content: "x" }, SECRET);
		const sealed = sealFor(cipher, "secret status", event);
		// The relay operator sees ciphertext with a routing h tag:
		const relaySees = sealedEvent(sealed);
		expect(toRoomMessage(relaySees).content).toBe(sealed);
		expect(toRoomMessage(relaySees).sealed).toBe(true);
		expect(toRoomMessage(relaySees).undecryptable).toBe(true);
		// A member holding the key reads the body:
		const memberSees = toRoomMessage(relaySees, cipher);
		expect(memberSees.content).toBe("secret status");
		expect(memberSees.undecryptable).toBeUndefined();
	});

	it("a member with the WRONG key reads `undecryptable`, never a wrong plaintext", () => {
		const event = finalizeEvent({ kind: 9, created_at: 100, tags: [["h", "room-1"]], content: "x" }, SECRET);
		const sealed = sealFor(cipher, "for key holders only", event);
		const message = toRoomMessage(sealedEvent(sealed), aesRoomCipher(keyless));
		expect(message.undecryptable).toBe(true);
		expect(message.content).toBe(sealed);
	});

	it("a body moved to another room does not open (the envelope is bound as AAD)", () => {
		const event = finalizeEvent({ kind: 9, created_at: 100, tags: [["h", "room-1"]], content: "x" }, SECRET);
		const sealed = sealFor(cipher, "room-1 business", event);
		const relocated = finalizeEvent({ kind: 9, created_at: 100, tags: [["h", "room-2"]], content: sealed }, SECRET);
		expect(toRoomMessage(relocated, cipher).undecryptable).toBe(true);
	});

	it("a sealed body copied into a NEW event (same room, another author, another `to`) does not open", () => {
		// The relay holds a sealed body; a member lifts it verbatim into their
		// own event — different signer, retagged `to` and `status` — and signs
		// it. The envelope binding catches the forgery.
		const original = finalizeEvent({ kind: 9, created_at: 100, tags: [["h", "room-1"]], content: "x" }, SECRET);
		const sealed = sealFor(cipher, "the owner's words", original);
		const forged = finalizeEvent(
			{ kind: 9, created_at: 999_999, tags: [["h", "room-1"], ["to", ME], ["status", "agent"]], content: sealed },
			generateRoomKey(),
		);
		const message = toRoomMessage(forged, cipher);
		expect(message.pubkey).not.toBe(original.pubkey);
		expect(message.undecryptable).toBe(true);
	});

	it("plaintext bodies pass through even on a ciphered client (mixed rooms work), marked sealed: false", () => {
		const message = toRoomMessage(roomEvent({}), cipher);
		expect(message).toMatchObject({ content: "working: started" });
		expect(message.undecryptable).toBeUndefined();
		expect(message.sealed).toBe(false);
	});

	it("a keyless member's plaintext line is deliverable but marked sealed: false", () => {
		const event = finalizeEvent({ kind: 9, created_at: 100, tags: [["h", "room-1"]], content: "do the thing" }, STRANGER_SECRET);
		const message = toRoomMessage(event, cipher);
		expect(message.content).toBe("do the thing");
		expect(message.sealed).toBe(false);
	});

	it("readRoomHistory opens sealed bodies like live ones", async () => {
		const event = finalizeEvent({ kind: 9, created_at: 100, tags: [["h", "room-1"]], content: "x" }, SECRET);
		const sealed = sealFor(cipher, "old sealed status", event);
		const { client } = fakeClient([], [sealedEvent(sealed)], cipher);
		const history = await readRoomHistory(client, "room-1");
		expect(history[0]!.content).toBe("old sealed status");
	});

	it("an undecryptable body is never dropped, only flagged", async () => {
		const { client } = fakeClient([], [sealedEvent(cipher.encrypt("unreadable here", "room-1"))]);
		const history = await readRoomHistory(client, "room-1");
		expect(history[0]!.undecryptable).toBe(true);
	});

	it("a key generated in one process opens bodies in another (BYO: key travels out-of-band)", () => {
		// Simulate the distribution path: member A generates and shares the hex;
		// member B decodes it in a fresh cipher.
		const hex = encodeRoomKey(generateRoomKey());
		const a = aesRoomCipher(decodeRoomKey(hex));
		const b = aesRoomCipher(decodeRoomKey(hex));
		expect(b.decrypt(a.encrypt("round trip across members", "room-1"), "room-1")).toBe(
			"round trip across members",
		);
	});
});
