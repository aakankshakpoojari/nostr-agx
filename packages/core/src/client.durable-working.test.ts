import { describe, expect, it, vi } from "vitest";
import { AgxClient } from "./client";
import type {
	PendingRequestRecord,
	PendingRequestStore,
} from "./pending-request-store";
import { encodeTaskEnvelope, type TaskResultEnvelope } from "./task";
import type { AgxIncomingMessage, AgxTransport } from "./transport";
import { TASK_CONTENT_TYPE } from "./wire";

/**
 * `working` updates and durable pending requests were added by two separate
 * changes. These tests pin the two together: progress never touches the stored
 * record, and a restart does not turn a finished request's late progress into
 * a plain message.
 */

const ALICE = "alice";
const BOB = "bob";
const CAROL = "carol";
const TASK = "stored-task";

class RecordingStore implements PendingRequestStore {
	readonly records = new Map<string, PendingRequestRecord>();
	readonly calls: string[] = [];
	/** When set, remove() does not finish until it does. */
	removeGate?: Promise<void>;

	constructor(...records: PendingRequestRecord[]) {
		for (const record of records) this.records.set(record.key, record);
	}

	list(): PendingRequestRecord[] {
		return [...this.records.values()];
	}

	save(record: PendingRequestRecord): void {
		this.calls.push(`save ${record.phase}`);
		this.records.set(record.key, { ...record });
	}

	remove(key: string): void | Promise<void> {
		this.calls.push("remove");
		this.records.delete(key);
		return this.removeGate;
	}
}

function stored(
	phase: PendingRequestRecord["phase"],
	deadlineAt: number,
): PendingRequestRecord {
	return {
		key: "op-1",
		taskId: TASK,
		peer: BOB,
		capability: "long.task",
		deadlineAt,
		phase,
	};
}

/** Alice's client on a wire that the test delivers replies into. */
function aliceOn(store: RecordingStore) {
	const inbox: AgxIncomingMessage[] = [];
	const transport: AgxTransport = {
		whoami: () => ALICE,
		publishMessage: async (_to, message) => ({
			ok: true,
			eventId: "sent",
			contextId: message.contextId ?? "",
		}),
		publishReceipt: async () => ({ ok: true }),
		poll: async () => ({ messages: [...inbox], receipts: [], complete: true }),
		resolvePeer: async () => ({ relays: [], card: null }),
	};
	const onMessage = vi.fn((_message: AgxIncomingMessage) => undefined);
	const client = new AgxClient({
		transport,
		pendingRequests: store,
		onMessage,
		startCursor: 0,
	});
	const deliver = (from: string, envelope: TaskResultEnvelope) => {
		const eventId = `event-${inbox.length + 1}`;
		inbox.push({
			from,
			text: encodeTaskEnvelope(envelope),
			contextId: envelope.taskId,
			eventId,
			createdAt: inbox.length + 1,
			messageId: eventId,
			subject: null,
			autoDepth: null,
			contentType: TASK_CONTENT_TYPE,
		});
	};
	return { client, deliver, onMessage };
}

const working = (taskId: string): TaskResultEnvelope => ({
	t: "res",
	taskId,
	status: "working",
	seq: 1,
});

const completed = (taskId: string): TaskResultEnvelope => ({
	t: "res",
	taskId,
	status: "completed",
	output: "done",
});

describe("working updates on durable requests", () => {
	it("hands a working update to the listener and keeps the record until the result", async () => {
		const store = new RecordingStore();
		const { client, deliver } = aliceOn(store);
		await client.restorePendingRequests();
		const onTaskStatus = vi.fn();
		const result = client.request(BOB, "long.task", {}, {
			onTaskStatus,
			storageKey: "op-1",
		});
		await vi.waitFor(() => expect(store.records.get("op-1")?.phase).toBe("waiting"));
		const taskId = store.records.get("op-1")?.taskId ?? "";

		deliver(BOB, working(taskId));
		await client.pump();
		expect(onTaskStatus).toHaveBeenCalledTimes(1);
		expect(store.calls).toEqual(["save publishing", "save waiting"]);

		deliver(BOB, completed(taskId));
		await client.pump();
		await expect(result).resolves.toBe("done");
		expect(store.calls).toEqual(["save publishing", "save waiting", "remove"]);
		await client.stop();
	});

	it("takes a working update after a restart without settling, storing or surfacing it", async () => {
		const store = new RecordingStore(stored("waiting", Date.now() + 60_000));
		const { client, deliver, onMessage } = aliceOn(store);
		const [recovered] = await client.restorePendingRequests();
		const settled = vi.fn();
		void recovered.result.then(settled, settled);

		deliver(BOB, working(TASK));
		await client.pump();
		expect(settled).not.toHaveBeenCalled();
		expect(onMessage).not.toHaveBeenCalled();
		expect(store.calls).toEqual([]);

		deliver(BOB, completed(TASK));
		await client.pump();
		await expect(recovered.result).resolves.toBe("done");
		await client.stop();
	});

	it("gives no progress to a request that stop() has already rejected", async () => {
		const store = new RecordingStore();
		const { client, deliver } = aliceOn(store);
		await client.restorePendingRequests();
		const onTaskStatus = vi.fn();
		const result = client.request(BOB, "long.task", {}, {
			onTaskStatus,
			storageKey: "op-1",
		});
		await vi.waitFor(() => expect(store.records.get("op-1")?.phase).toBe("waiting"));
		const taskId = store.records.get("op-1")?.taskId ?? "";

		// stop() is held while it removes the stored record.
		let finishRemove: () => void = () => undefined;
		store.removeGate = new Promise((resolve) => {
			finishRemove = resolve;
		});
		const stopping = client.stop();
		await expect(result).rejects.toThrow("AGX client stopped");
		deliver(BOB, working(taskId));
		await client.pump();
		expect(onTaskStatus).not.toHaveBeenCalled();

		finishRemove();
		await stopping;
	});

	it.each([
		["expired while the process was down", "waiting", -1],
		["was cut off while publishing", "publishing", 60_000],
	] as const)(
		"drops the peer's late working update for a restored request that %s",
		async (_why, phase, remainingMs) => {
			const store = new RecordingStore(stored(phase, Date.now() + remainingMs));
			const { client, deliver, onMessage } = aliceOn(store);
			const [recovered] = await client.restorePendingRequests();
			await expect(recovered.result).rejects.toThrow();

			deliver(BOB, working(TASK));
			// Another peer's message is not progress on this request.
			deliver(CAROL, working(TASK));
			await client.pump();

			expect(onMessage.mock.calls.map(([message]) => message.from)).toEqual([CAROL]);
			await client.stop();
		},
	);
});
