import { InMemorySeenStore, type AgxPollResult, type AgxTransport, type PendingRequestStore } from "@nostr-agx/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Requester } from "./requester.js";

/** A transport that sends, and never brings a result back. */
function silentTransport() {
	let polls = 0;
	const transport: AgxTransport = {
		whoami: () => "me",
		publishMessage: async () => ({ ok: true, eventId: "e", contextId: "c" }),
		publishReceipt: async () => ({ ok: true }),
		poll: async (): Promise<AgxPollResult> => {
			polls += 1;
			return { messages: [], receipts: [], complete: true };
		},
		resolvePeer: async () => ({ relays: [], card: null }),
	};
	return { transport, polls: () => polls };
}

describe("Requester", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("stops waiting, and polling, when its caller goes away", async () => {
		const { transport, polls } = silentTransport();
		const requester = new Requester(transport);
		const gone = new AbortController();
		const result = requester.request("peer", "x.y", {}, 60_000, gone.signal);
		await new Promise((r) => setTimeout(r, 1500));
		expect(polls()).toBeGreaterThan(0);
		gone.abort();
		await expect(result).rejects.toThrow("abandoned");
		const after = polls();
		await new Promise((r) => setTimeout(r, 2500));
		// Nobody waits: the result poll has stopped.
		expect(polls()).toBeLessThanOrEqual(after + 1);
		requester.stop();
	});

	it("restores the full gateway waiting capacity", async () => {
		const { transport } = silentTransport();
		const records = Array.from({ length: 320 }, (_, index) => ({
			key: `operation-${index}`,
			taskId: `task-${index}`,
			peer: "peer",
			capability: "x.y",
			deadlineAt: null,
			phase: "waiting" as const,
		}));
		const store: PendingRequestStore = {
			list: () => records,
			save: () => undefined,
			remove: () => undefined,
		};
		const requester = new Requester(transport, undefined, store);
		const recovered = await requester.restore();
		expect(recovered).toHaveLength(320);
		await requester.stop();
	});

	it("replaces its client once after a long idle spell, not on every request that settles before a poll", async () => {
		const { transport } = silentTransport();
		let lists = 0;
		const store: PendingRequestStore = {
			list: () => {
				lists += 1;
				return [];
			},
			save: () => undefined,
			remove: () => undefined,
		};
		const requester = new Requester(transport, undefined, store);
		// Only the clock moves: the result poll's own timers stay real.
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(Date.now() + 3 * 24 * 60 * 60 * 1000);
		const gone = new AbortController();
		gone.abort();
		await expect(requester.request("peer", "x.y", {}, 60_000, gone.signal)).rejects.toThrow("abandoned");
		await expect(requester.request("peer", "x.y", {}, 60_000, gone.signal)).rejects.toThrow("abandoned");
		// One replacement for the idle spell, so one restore: the second request reuses it.
		expect(lists).toBe(1);
		await requester.stop();
	});

	it("resumes from the saved cursor on restore and advances it only on complete polls", async () => {
		const seenSince: number[] = [];
		let complete = false;
		const transport: AgxTransport = {
			whoami: () => "me",
			pollLookbackSec: 100,
			publishMessage: async () => ({ ok: true, eventId: "e", contextId: "c" }),
			publishReceipt: async () => ({ ok: true }),
			poll: async ({ since }): Promise<AgxPollResult> => {
				seenSince.push(since);
				return { messages: [], receipts: [], complete };
			},
			resolvePeer: async () => ({ relays: [], card: null }),
		};
		let storedCursor = 5_000;
		const savedCursors: number[] = [];
		let flushes = 0;
		const seen = new InMemorySeenStore();
		const requesterSeen = Object.assign(seen, {
			flush: () => {
				flushes += 1;
			},
			holdFor: vi.fn(),
		});
		const records = [
			{
				key: "op-1",
				taskId: "task-1",
				peer: "peer",
				capability: "x.y",
				deadlineAt: null,
				phase: "waiting" as const,
			},
		];
		const store: PendingRequestStore = {
			list: () => records,
			save: () => undefined,
			remove: () => undefined,
		};
		const requester = new Requester(transport, undefined, store, 10, {
			seen: requesterSeen,
			cursorStore: {
				load: () => storedCursor,
				save: (cursor) => {
					storedCursor = cursor;
					savedCursors.push(cursor);
				},
			},
		});
		await requester.restore();
		await new Promise((r) => setTimeout(r, 1500));
		// Incomplete poll: reaches back from saved cursor (5000 - 120 overlap - 100 lookback = 4780)
		// and does not advance the saved cursor.
		expect(seenSince[0]).toBe(4780);
		expect(savedCursors).toHaveLength(0);

		complete = true;
		await new Promise((r) => setTimeout(r, 1300));
		expect(savedCursors.length).toBeGreaterThan(0);
		expect(storedCursor).toBeGreaterThan(5_000);
		expect(flushes).toBeGreaterThan(0);
		expect(requesterSeen.holdFor).toHaveBeenCalledWith(storedCursor);
		await requester.stop();
	});
});
