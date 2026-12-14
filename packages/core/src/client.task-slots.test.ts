import { describe, expect, it } from "vitest";
import { AgxClient } from "./client";
import {
	encodeTaskEnvelope,
	parseTaskEnvelope,
	type Task,
	type TaskEnvelope,
} from "./task";
import type { AgxIncomingMessage, AgxTransport } from "./transport";
import { TASK_CONTENT_TYPE } from "./wire";

const WORKER = "worker";
const CALLER = "caller";
const HELPER = "helper";

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 10));

function gate() {
	let open: () => void = () => undefined;
	const opened = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { opened, open };
}

/** One client on an in-memory transport. The test hands it each inbound message
 * itself, so it fixes the order tasks and subtask results arrive in. */
async function startWorker(maxConcurrentTasks?: number) {
	const sent: TaskEnvelope[] = [];
	let listener: ((msg: AgxIncomingMessage) => void | Promise<void>) | undefined;
	let delivered = 0;
	const transport: AgxTransport = {
		whoami: () => WORKER,
		publishMessage: async (_to, message) => {
			const envelope = parseTaskEnvelope(message.text);
			if (envelope) sent.push(envelope);
			return {
				ok: true,
				eventId: `out-${sent.length}`,
				contextId: message.contextId ?? "",
			};
		},
		publishReceipt: async () => ({ ok: true }),
		poll: async () => ({ messages: [], receipts: [], complete: true }),
		resolvePeer: async () => ({ relays: [], card: null }),
		onMessage: (handler) => {
			listener = handler;
		},
	};
	const client = new AgxClient({
		transport,
		authorize: "accept-all",
		maxConcurrentTasks,
	});
	const listen = () => client.start({ pollIntervalMs: 0, advertise: false });
	await listen();

	// Delivery is not awaited: a task's delivery resolves only once it has a slot.
	const deliver = async (from: string, envelope: TaskEnvelope) => {
		delivered += 1;
		void listener?.({
			from,
			text: encodeTaskEnvelope(envelope),
			contextId: envelope.taskId,
			eventId: `in-${delivered}`,
			messageId: `in-${delivered}`,
			createdAt: Math.floor(Date.now() / 1000),
			subject: null,
			autoDepth: null,
			contentType: TASK_CONTENT_TYPE,
		});
		await settle();
	};
	/** Send the worker a task for `capability`, with the same task id. */
	const task = (capability: string) =>
		deliver(CALLER, {
			t: "req",
			taskId: capability,
			capability,
			payload: {},
			supportsInput: true,
		});

	return {
		client,
		listen,
		deliver,
		task,
		/** Spawn the subtask `name` from a running task. */
		spawn: (parent: Task, name: string) =>
			client.request(HELPER, "sub", name, {
				timeoutMs: 0,
				spawnOf: { from: parent.from, taskId: parent.taskId },
			}),
		/** Deliver the result of the subtask `name`. */
		answer: async (name: string, status: "completed" | "failed" = "completed") => {
			const request = sent.find((e) => e.t === "req" && e.payload === name);
			if (!request) throw new Error(`subtask ${name} was not sent`);
			await deliver(HELPER, {
				t: "res",
				taskId: request.taskId,
				status,
				...(status === "completed" ? { output: name } : { error: name }),
			});
		},
		/** The final result the worker sent for a task, if it sent one. */
		resultOf: (taskId: string) =>
			sent.find(
				(e) =>
					e.t === "res" &&
					e.taskId === taskId &&
					(e.status === "completed" || e.status === "failed"),
			),
		inputRequestId: () => {
			const asked = sent.find(
				(e) => e.t === "res" && e.status === "input-required",
			);
			if (asked?.t !== "res" || asked.status !== "input-required") {
				throw new Error("no input was asked for");
			}
			return asked.inputRequestId;
		},
		/** How many new tasks run side by side now: the limit the client really
		 * applies, which is `maxConcurrentTasks` when no slot is left taken. */
		sideBySide: async () => {
			const hold = gate();
			let running = 0;
			const offered = (maxConcurrentTasks ?? 1) + 1;
			for (let i = 0; i < offered; i++) {
				client.handle(`probe-${i}`, async () => {
					running += 1;
					await hold.opened;
				});
				await task(`probe-${i}`);
			}
			const atOnce = running;
			hold.open();
			await settle();
			return atOnce;
		},
	};
}

describe("AgxClient task slots when a task has more than one wait", () => {
	/** Both subtasks answer while other tasks hold every slot, so both waits
	 * queue to take the parent's slot back. */
	async function twoQueuedWaits(maxConcurrentTasks?: number) {
		const worker = await startWorker(maxConcurrentTasks);
		worker.client.handle("parent", (task) =>
			Promise.all([worker.spawn(task, "a"), worker.spawn(task, "b")]),
		);
		await worker.task("parent");
		const holds = [];
		for (let i = 0; i < (maxConcurrentTasks ?? 1); i++) {
			const hold = gate();
			holds.push(hold);
			worker.client.handle(`hold-${i}`, () => hold.opened);
			await worker.task(`hold-${i}`);
		}
		await worker.answer("a");
		await worker.answer("b");
		expect(worker.resultOf("parent")).toBeUndefined();
		return { worker, holds };
	}

	it("leaves no slot taken after two queued waits of one task", async () => {
		const { worker, holds } = await twoQueuedWaits(2);
		for (const hold of holds) hold.open();
		await settle();
		expect(worker.resultOf("parent")).toMatchObject({
			status: "completed",
			output: ["a", "b"],
		});
		expect(await worker.sideBySide()).toBe(2);
		await worker.client.stop();
	});

	it("resumes a task with two queued waits as soon as one slot is free", async () => {
		const { worker, holds } = await twoQueuedWaits(2);
		holds[0]!.open();
		await settle();
		expect(worker.resultOf("parent")).toMatchObject({ status: "completed" });
		holds[1]!.open();
		await settle();
		await worker.client.stop();
	});

	it("resumes a task with two queued waits at the default limit of 1", async () => {
		const { worker, holds } = await twoQueuedWaits();
		holds[0]!.open();
		await settle();
		expect(worker.resultOf("parent")).toMatchObject({
			status: "completed",
			output: ["a", "b"],
		});
		expect(await worker.sideBySide()).toBe(1);
		await worker.client.stop();
	});

	it("resumes a task whose input wait and subtask wait are both queued", async () => {
		const worker = await startWorker();
		const hold = gate();
		worker.client.handle("parent", (task, ctx) =>
			Promise.all([
				ctx.requestInput({ prompt: "go on?" }),
				worker.spawn(task, "a"),
			]),
		);
		worker.client.handle("hold", () => hold.opened);
		await worker.task("parent");
		await worker.task("hold");
		await worker.answer("a");
		await worker.deliver(CALLER, {
			t: "input",
			taskId: "parent",
			inputRequestId: worker.inputRequestId(),
			input: "yes",
		});
		hold.open();
		await settle();
		expect(worker.resultOf("parent")).toMatchObject({
			status: "completed",
			output: ["yes", "a"],
		});
		expect(await worker.sideBySide()).toBe(1);
		await worker.client.stop();
	});

	it("takes no slot for a subtask that answers after its task has failed", async () => {
		const worker = await startWorker();
		worker.client.handle("parent", (task) =>
			Promise.all([worker.spawn(task, "a"), worker.spawn(task, "b")]),
		);
		await worker.task("parent");
		await worker.answer("a", "failed");
		expect(worker.resultOf("parent")).toMatchObject({ status: "failed" });
		await worker.answer("b");
		expect(await worker.sideBySide()).toBe(1);
		await worker.client.stop();
	});

	it("takes no slot for a subtask that answers after its task has returned", async () => {
		const worker = await startWorker();
		const finish = gate();
		let late: Promise<unknown> | undefined;
		worker.client.handle("parent", async (task) => {
			late = worker.spawn(task, "a");
			await finish.opened;
			return "done";
		});
		await worker.task("parent");
		finish.open();
		await settle();
		expect(worker.resultOf("parent")).toMatchObject({ status: "completed" });
		await worker.answer("a");
		// The request itself still delivers its result.
		await expect(late).resolves.toBe("a");
		expect(await worker.sideBySide()).toBe(1);
		await worker.client.stop();
	});

	it("hands the slot on when a task ends while its wait is queued", async () => {
		const worker = await startWorker();
		const finish = gate();
		const hold = gate();
		let late: Promise<unknown> | undefined;
		let nextRan = false;
		worker.client.handle("parent", async (task) => {
			late = worker.spawn(task, "a");
			await finish.opened;
			return "done";
		});
		worker.client.handle("hold", () => hold.opened);
		worker.client.handle("next", () => {
			nextRan = true;
		});
		await worker.task("parent");
		await worker.task("hold");
		await worker.answer("a"); // queues for the slot "hold" has
		await worker.task("next"); // queues behind it
		finish.open();
		await settle();
		hold.open();
		await settle();
		expect(nextRan).toBe(true);
		await expect(late).resolves.toBe("a");
		expect(await worker.sideBySide()).toBe(1);
		await worker.client.stop();
	});

	it("fails both queued waits of one task on stop(), leaving no slot taken", async () => {
		const worker = await startWorker();
		const hold = gate();
		let waits: PromiseSettledResult<unknown>[] = [];
		worker.client.handle("parent", async (task) => {
			waits = await Promise.allSettled([
				worker.spawn(task, "a"),
				worker.spawn(task, "b"),
			]);
		});
		worker.client.handle("hold", () => hold.opened);
		await worker.task("parent");
		await worker.task("hold");
		await worker.answer("a");
		await worker.answer("b");
		await worker.client.stop();
		await settle();
		const stopped = {
			status: "rejected",
			reason: new Error("AGX client stopped while waiting for a task slot"),
		};
		expect(waits).toEqual([stopped, stopped]);
		hold.open();
		await worker.client.tasksSettled();
		await worker.listen();
		expect(await worker.sideBySide()).toBe(1);
		await worker.client.stop();
	});

	it("queues again when a task waits a second time after a queued grant", async () => {
		const worker = await startWorker();
		const first = gate();
		const second = gate();
		worker.client.handle("parent", async (task) => {
			await worker.spawn(task, "a");
			await worker.spawn(task, "b");
			return "done";
		});
		worker.client.handle("hold-1", () => first.opened);
		worker.client.handle("hold-2", () => second.opened);
		await worker.task("parent");
		await worker.task("hold-1");
		await worker.answer("a"); // queues for the slot "hold-1" has
		first.open();
		await settle(); // the grant resumes the task, which spawns "b" and parks
		await worker.task("hold-2");
		await worker.answer("b"); // queues again, behind "hold-2"
		expect(worker.resultOf("parent")).toBeUndefined();
		second.open();
		await settle();
		expect(worker.resultOf("parent")).toMatchObject({ status: "completed" });
		expect(await worker.sideBySide()).toBe(1);
		await worker.client.stop();
	});
});
