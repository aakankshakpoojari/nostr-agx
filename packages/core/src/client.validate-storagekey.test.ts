import { describe, expect, it, vi } from "vitest";
import { AgxClient } from "./client";
import { AgxInvalidInputError } from "./errors";
import { randomId } from "./id";
import type {
	PendingRequestRecord,
	PendingRequestStore,
} from "./pending-request-store";
import {
	encodeTaskEnvelope,
	parseTaskEnvelope,
	type TaskRequestEnvelope,
} from "./task";
import type {
	AgxIncomingMessage,
	AgxPeerCard,
	AgxTransport,
} from "./transport";
import { TASK_CONTENT_TYPE } from "./wire";

/**
 * `request()` takes two options that two separate changes added: `validate`
 * (check the payload against the peer's typed skill before anything is sent)
 * and `storageKey` (the key a durable pending-request record is filed under).
 * These tests pin the two together: the checked value is what goes on the
 * wire, the record sits under the caller's key, and a refused payload leaves
 * no record behind.
 */

const ALICE = "alice";
const BOB = "bob";
const CAPABILITY = "invoice.review";

const reviewCard: AgxPeerCard = {
	displayName: "Billing",
	capabilities: [CAPABILITY],
	nip05: null,
	skills: [
		{
			id: CAPABILITY,
			description: "Review an invoice",
			inputSchema: {
				type: "object",
				required: ["a"],
				properties: { a: { type: "number" } },
			},
		},
	],
};

/** Keeps the records and the order of every save and remove. */
class RecordingStore implements PendingRequestStore {
	readonly records = new Map<string, PendingRequestRecord>();
	readonly calls: string[] = [];

	list(): PendingRequestRecord[] {
		return [...this.records.values()];
	}

	save(record: PendingRequestRecord): void {
		this.calls.push(`save ${record.phase} ${record.key}`);
		this.records.set(record.key, { ...record });
	}

	remove(key: string): void {
		this.calls.push(`remove ${key}`);
		this.records.delete(key);
	}
}

/** Alice's side of a wire: what she publishes, and what Bob's replies she polls. */
class Wire {
	private sequence = 0;
	readonly published: Array<{ to: string; text: string }> = [];
	private readonly inbox: AgxIncomingMessage[] = [];
	readonly resolvePeer = vi.fn(async () => {
		if (this.card instanceof Error) throw this.card;
		return { relays: [], card: this.card };
	});

	constructor(private readonly card: AgxPeerCard | null | Error) {}

	transport(): AgxTransport {
		return {
			whoami: () => ALICE,
			publishMessage: async (to, message) => {
				this.published.push({ to, text: message.text });
				return {
					ok: true,
					eventId: `sent-${this.sequence}`,
					contextId: message.contextId ?? randomId(),
				};
			},
			publishReceipt: async () => ({ ok: true }),
			poll: async () => ({
				messages: [...this.inbox],
				receipts: [],
				complete: true,
			}),
			resolvePeer: this.resolvePeer,
		};
	}

	requests(): TaskRequestEnvelope[] {
		return this.published.flatMap(({ text }) => {
			const envelope = parseTaskEnvelope(text);
			return envelope?.t === "req" ? [envelope] : [];
		});
	}

	/** Bob answers a request that Alice sent. */
	reply(taskId: string, output: unknown): void {
		const eventId = `event-${++this.sequence}`;
		this.inbox.push({
			from: BOB,
			text: encodeTaskEnvelope({
				t: "res",
				taskId,
				status: "completed",
				output,
			}),
			contextId: taskId,
			eventId,
			createdAt: this.sequence,
			messageId: eventId,
			subject: null,
			autoDepth: null,
			contentType: TASK_CONTENT_TYPE,
		});
	}
}

async function waitFor(check: () => boolean): Promise<void> {
	for (let attempt = 0; attempt < 200; attempt++) {
		if (check()) return;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error("condition did not become true");
}

async function durableClient(
	wire: Wire,
	store: RecordingStore,
): Promise<AgxClient> {
	const client = new AgxClient({
		transport: wire.transport(),
		pendingRequests: store,
		startCursor: 0,
	});
	await client.restorePendingRequests();
	return client;
}

/** A payload that answers `{ a: 1 }` the first time it is encoded (so it
 * passes the peer's schema) and something the schema refuses afterwards. Only
 * the value the check saw is allowed on the wire. */
function changesWhenEncodedAgain(): { toJSON: () => unknown } {
	let encoded = 0;
	return { toJSON: () => (encoded++ === 0 ? { a: 1 } : { a: "one" }) };
}

describe("request() with both validate and storageKey", () => {
	it("sends the checked value and files the record under the storageKey until the result arrives", async () => {
		const wire = new Wire(reviewCard);
		const store = new RecordingStore();
		const alice = await durableClient(wire, store);

		const pending = alice.request(BOB, CAPABILITY, changesWhenEncodedAgain(), {
			validate: true,
			storageKey: "op-1",
		});
		await waitFor(() => store.calls.length === 2);

		const [request] = wire.requests();
		expect(wire.requests()).toHaveLength(1);
		expect(request.payload).toEqual({ a: 1 });
		expect(request.taskId).not.toBe("op-1");
		expect(store.calls).toEqual(["save publishing op-1", "save waiting op-1"]);
		const record = store.records.get("op-1");
		expect(record).toMatchObject({
			key: "op-1",
			taskId: request.taskId,
			peer: BOB,
			capability: CAPABILITY,
			phase: "waiting",
		});
		// The record is correlation only: neither the raw nor the checked payload.
		expect(Object.keys(record ?? {}).sort()).toEqual([
			"capability",
			"deadlineAt",
			"key",
			"peer",
			"phase",
			"taskId",
		]);

		wire.reply(request.taskId, { ok: true });
		await alice.pump();
		await expect(pending).resolves.toEqual({ ok: true });
		expect(store.calls).toEqual([
			"save publishing op-1",
			"save waiting op-1",
			"remove op-1",
		]);
		expect(store.records.size).toBe(0);
		await alice.stop();
	});

	it("stores nothing for storageKey null, but still sends the checked value", async () => {
		const wire = new Wire(reviewCard);
		const store = new RecordingStore();
		const alice = await durableClient(wire, store);

		const pending = alice.request(BOB, CAPABILITY, changesWhenEncodedAgain(), {
			validate: true,
			storageKey: null,
		});
		await waitFor(() => wire.requests().length === 1);
		const [request] = wire.requests();
		expect(request.payload).toEqual({ a: 1 });

		wire.reply(request.taskId, { ok: true });
		await alice.pump();
		await expect(pending).resolves.toEqual({ ok: true });
		expect(store.calls).toEqual([]);
		expect(store.records.size).toBe(0);
		await alice.stop();
	});

	it("files the record under the task id when there is no storageKey", async () => {
		const wire = new Wire(reviewCard);
		const store = new RecordingStore();
		const alice = await durableClient(wire, store);

		const pending = alice.request(BOB, CAPABILITY, changesWhenEncodedAgain(), {
			validate: true,
		});
		await waitFor(() => store.calls.length === 2);
		const [request] = wire.requests();
		expect(request.payload).toEqual({ a: 1 });
		expect(store.calls).toEqual([
			`save publishing ${request.taskId}`,
			`save waiting ${request.taskId}`,
		]);

		wire.reply(request.taskId, { ok: true });
		await alice.pump();
		await expect(pending).resolves.toEqual({ ok: true });
		expect(store.calls.at(-1)).toBe(`remove ${request.taskId}`);
		expect(store.records.size).toBe(0);
		await alice.stop();
	});

	for (const storageKey of ["op-4", null, undefined] as const) {
		it(`a refused payload sends nothing and leaves no record (storageKey ${JSON.stringify(storageKey) ?? "unset"})`, async () => {
			const wire = new Wire(reviewCard);
			const store = new RecordingStore();
			const alice = await durableClient(wire, store);

			const error = await alice
				.request(
					BOB,
					CAPABILITY,
					{ a: "hello" },
					{ validate: true, storageKey },
				)
				.catch((caught: unknown) => caught);

			expect(error).toBeInstanceOf(AgxInvalidInputError);
			expect((error as AgxInvalidInputError).problem).toContain(
				"expected number",
			);
			expect(wire.published).toEqual([]);
			expect(store.calls).toEqual([]);
			expect(store.records.size).toBe(0);
			await alice.stop();
		});
	}

	it("a failed card lookup sends the payload unchecked and still files the record under the storageKey", async () => {
		const wire = new Wire(new Error("lookup failed"));
		const store = new RecordingStore();
		const alice = await durableClient(wire, store);

		const pending = alice.request(
			BOB,
			CAPABILITY,
			{ a: "hello" },
			{ validate: true, storageKey: "op-5" },
		);
		await waitFor(() => store.calls.length === 2);
		const [request] = wire.requests();
		expect(request.payload).toEqual({ a: "hello" });
		expect(store.calls).toEqual(["save publishing op-5", "save waiting op-5"]);

		wire.reply(request.taskId, { ok: true });
		await alice.pump();
		await expect(pending).resolves.toEqual({ ok: true });
		expect(store.records.size).toBe(0);
		await alice.stop();
	});

	it("still refuses a durable client that was never restored, before anything is sent or stored", async () => {
		const wire = new Wire(reviewCard);
		const store = new RecordingStore();
		const alice = new AgxClient({
			transport: wire.transport(),
			pendingRequests: store,
			startCursor: 0,
		});

		await expect(
			alice.request(BOB, CAPABILITY, { a: 1 }, {
				validate: true,
				storageKey: "op-6",
			}),
		).rejects.toThrow(/must be restored/);
		expect(wire.published).toEqual([]);
		expect(store.calls).toEqual([]);
		await alice.stop();
	});

	it("streamRequest sends the checked value and never files a record", async () => {
		const wire = new Wire(reviewCard);
		const store = new RecordingStore();
		const alice = await durableClient(wire, store);

		const stream = await alice.streamRequest(
			BOB,
			CAPABILITY,
			changesWhenEncodedAgain(),
			{ validate: true },
		);
		const [request] = wire.requests();
		expect(request.payload).toEqual({ a: 1 });
		expect(store.calls).toEqual([]);

		wire.reply(request.taskId, { ok: true });
		await alice.pump();
		await expect(stream.result).resolves.toEqual({ ok: true });
		expect(store.calls).toEqual([]);
		await alice.stop();
	});

	/** Holds the next card lookup open until the returned function is called. */
	function holdLookup(wire: Wire): () => void {
		let release!: () => void;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		wire.resolvePeer.mockImplementationOnce(async () => {
			await held;
			return { relays: [], card: reviewCard };
		});
		return release;
	}

	it.each([
		["stop()", {}],
		["stop({ preservePending: true })", { preservePending: true }],
	])("%s during the card lookup sends and stores nothing", async (_name, stopOptions) => {
		const wire = new Wire(reviewCard);
		const store = new RecordingStore();
		const alice = await durableClient(wire, store);
		const release = holdLookup(wire);

		const outcome = alice
			.request(BOB, CAPABILITY, { a: 1 }, { validate: true, storageKey: "op-7" })
			.then(
				() => "resolved",
				(error: Error) => error.message,
			);
		await alice.stop(stopOptions);
		release();
		await new Promise((resolve) => setTimeout(resolve, 20));

		expect(wire.published).toEqual([]);
		expect(store.calls).toEqual([]);
		await expect(
			Promise.race([outcome, Promise.resolve("still pending")]),
		).resolves.toBe("AGX client stopped");
	});

	it("stop() during a card lookup that then fails sends nothing", async () => {
		const wire = new Wire(reviewCard);
		const store = new RecordingStore();
		const alice = await durableClient(wire, store);
		let fail!: (error: Error) => void;
		wire.resolvePeer.mockImplementationOnce(
			() =>
				new Promise((_resolve, reject) => {
					fail = reject;
				}),
		);

		const outcome = alice
			.streamRequest(BOB, CAPABILITY, { a: 1 }, { validate: true })
			.then(
				() => "sent",
				(error: Error) => error.message,
			);
		await alice.stop();
		fail(new Error("relay down"));
		await new Promise((resolve) => setTimeout(resolve, 20));

		expect(wire.published).toEqual([]);
		await expect(
			Promise.race([outcome, Promise.resolve("still pending")]),
		).resolves.toBe("AGX client stopped");
	});

	// The lookup's answer reaches the caller a few microtasks after it resolves.
	// Whenever stop() lands in that stretch, nothing may be left behind.
	it.each([0, 1, 2, 3, 4, 5, 6, 7, 8])(
		"a stop() %i microtasks after the lookup leaves no record and no pending request",
		async (ticks) => {
			for (const streaming of [false, true]) {
				const wire = new Wire(reviewCard);
				const store = new RecordingStore();
				const alice = await durableClient(wire, store);
				const release = holdLookup(wire);

				const started = streaming
					? alice
							.streamRequest(BOB, CAPABILITY, { a: 1 }, { validate: true })
							.then((stream) => stream.result)
					: alice.request(BOB, CAPABILITY, { a: 1 }, {
							validate: true,
							storageKey: "op-8",
						});
				const outcome = started.then(
					() => "resolved",
					(error: Error) => error.message,
				);
				release();
				for (let tick = 0; tick < ticks; tick++) await null;
				await alice.stop();
				await new Promise((resolve) => setTimeout(resolve, 20));

				expect(store.records.size).toBe(0);
				await expect(
					Promise.race([outcome, Promise.resolve("still pending")]),
				).resolves.toBe("AGX client stopped");
			}
		},
	);

	it("does not look the peer up for a durable client that was never restored", async () => {
		const wire = new Wire(reviewCard);
		const alice = new AgxClient({
			transport: wire.transport(),
			pendingRequests: new RecordingStore(),
			startCursor: 0,
		});

		await expect(
			alice.request(BOB, CAPABILITY, { a: 1 }, { validate: true }),
		).rejects.toThrow(/must be restored/);
		expect(wire.resolvePeer).not.toHaveBeenCalled();
		await alice.stop();
	});
});
