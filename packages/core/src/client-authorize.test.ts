import { describe, expect, it, vi } from "vitest";
import { AgxClient } from "./client";
import { encodeTaskEnvelope, parseTaskEnvelope } from "./task";
import type { TaskEnvelope, TaskResultEnvelope } from "./task";
import type { AgxIncomingMessage, AgxTransport } from "./transport";
import { TASK_CONTENT_TYPE } from "./wire";

// An owner can change who is allowed while a task is still waiting: in the
// queue for a free slot, for the requester's answer, or for a subtask its
// handler awaits. These tests pin that `authorize` is asked again before a task
// goes on after any of those waits, and that a "no" ends the task silently:
// nothing more is sent to the peer, and the request goes to `onMessage`.

const BOB = "bob";
const X = "peer-x";
const Z = "peer-z";

const pause = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean, what: string): Promise<void> {
	for (let i = 0; i < 400; i++) {
		if (check()) return;
		await pause(5);
	}
	throw new Error(`timed out waiting for ${what}`);
}

function gate() {
	let open: () => void = () => undefined;
	const opened = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { opened, open };
}

let sequence = 0;

function message(from: string, envelope: TaskEnvelope): AgxIncomingMessage {
	const id = `event-${++sequence}`;
	return {
		from,
		eventId: id,
		createdAt: Math.floor(Date.now() / 1000),
		transportId: `wrap-${id}`,
		text: encodeTaskEnvelope(envelope),
		contextId: envelope.taskId,
		messageId: `message-${id}`,
		subject: null,
		autoDepth: null,
		contentType: TASK_CONTENT_TYPE,
	};
}

function request(from: string, taskId: string, supportsInput = false): AgxIncomingMessage {
	return message(from, {
		t: "req",
		taskId,
		capability: "work",
		payload: {},
		...(supportsInput ? { supportsInput: true } : {}),
	});
}

/** The agent's side of the wire: records what it publishes, takes a live
 * delivery the way a relay subscription would, and serves `pump()` from `inbox`. */
function wire() {
	const published: Array<{ to: string; text: string }> = [];
	const inbox: AgxIncomingMessage[] = [];
	const listeners: Array<(msg: AgxIncomingMessage) => void | Promise<void>> = [];
	const transport: AgxTransport = {
		whoami: () => BOB,
		async publishMessage(to, msg) {
			published.push({ to, text: msg.text });
			return { ok: true, eventId: "sent", contextId: msg.contextId ?? "context" };
		},
		async publishReceipt() {
			return { ok: true };
		},
		async poll() {
			return { messages: [...inbox], receipts: [], complete: true };
		},
		async resolvePeer() {
			return { relays: [], card: null };
		},
		onMessage(listener) {
			listeners.push(listener);
			return () => {
				listeners.splice(listeners.indexOf(listener), 1);
			};
		},
	};
	const results = (peer: string): TaskResultEnvelope[] =>
		published
			.filter((entry) => entry.to === peer)
			.map((entry) => parseTaskEnvelope(entry.text))
			.filter((env): env is TaskResultEnvelope => env?.t === "res");
	return {
		transport,
		inbox,
		/** What was sent to `peer` about tasks, as "taskId:status". */
		resultsTo: (peer: string) => results(peer).map((r) => `${r.taskId}:${r.status}`),
		inputRequestId(peer: string, taskId: string): string {
			for (const r of results(peer)) {
				if (r.taskId === taskId && r.status === "input-required") return r.inputRequestId;
			}
			throw new Error(`no input requirement was sent for ${taskId}`);
		},
		deliver: async (msg: AgxIncomingMessage) => {
			await Promise.all(listeners.map((listener) => listener(msg)));
		},
	};
}

describe("AgxClient asks authorize again when a waiting task would start or go on", () => {
	it("does not start a queued task once its peer is no longer allowed", async () => {
		const peer = wire();
		const allowed = new Set([X]);
		const authorize = vi.fn(async ({ from }: { from: string }) => allowed.has(from));
		const onMessage = vi.fn();
		const client = new AgxClient({ transport: peer.transport, authorize, onMessage });
		const ran: string[] = [];
		const running = gate();
		client.handle("work", async (task) => {
			ran.push(task.taskId);
			if (task.taskId === "first") await running.opened;
			return `done ${task.taskId}`;
		});
		await client.start({ pollIntervalMs: 0, advertise: false });

		const firstDelivery = peer.deliver(request(X, "first"));
		await until(() => ran.length === 1, "the first handler to start");
		const queued = request(X, "queued");
		const queuedDelivery = peer.deliver(queued);
		await until(() => authorize.mock.calls.length === 2, "the queued request to be authorized");

		allowed.delete(X);
		running.open();
		await Promise.all([firstDelivery, queuedDelivery]);
		await client.tasksSettled();

		expect(ran).toEqual(["first"]);
		expect(peer.resultsTo(X)).toEqual(["first:completed"]);
		expect(onMessage).toHaveBeenCalledTimes(1);
		expect(onMessage).toHaveBeenCalledWith(queued);
		expect(authorize).toHaveBeenCalledTimes(3);
		await client.stop();
	});

	it("does not start a task waiting for a free slot once its peer is no longer allowed", async () => {
		const peer = wire();
		const allowed = new Set([X]);
		const authorize = vi.fn(async ({ from }: { from: string }) => allowed.has(from));
		const onMessage = vi.fn();
		const client = new AgxClient({
			transport: peer.transport,
			authorize,
			onMessage,
			maxConcurrentTasks: 2,
		});
		const ran: string[] = [];
		const running = gate();
		client.handle("work", async (task) => {
			ran.push(task.taskId);
			await running.opened;
			return "ok";
		});
		const third = request(X, "c");
		peer.inbox.push(request(X, "a"), request(X, "b"), third);

		const pumping = client.pump();
		await until(
			() => ran.length === 2 && authorize.mock.calls.length === 3,
			"two handlers to run and the third request to be authorized",
		);
		allowed.delete(X);
		running.open();
		await pumping;
		await client.tasksSettled();

		expect(ran).toEqual(["a", "b"]);
		expect(peer.resultsTo(X).sort()).toEqual(["a:completed", "b:completed"]);
		expect(onMessage).toHaveBeenCalledTimes(1);
		expect(onMessage).toHaveBeenCalledWith(third);
	});

	it("does not continue a task waiting for input once its peer is no longer allowed", async () => {
		const peer = wire();
		const allowed = new Set([X]);
		const authorize = vi.fn(async ({ from }: { from: string }) => allowed.has(from));
		const onMessage = vi.fn();
		const client = new AgxClient({ transport: peer.transport, authorize, onMessage });
		const continued: unknown[] = [];
		client.handle("work", async (_task, ctx) => {
			const answer = await ctx.requestInput({ prompt: "Proceed?" });
			continued.push(answer);
			return "finished";
		});
		await client.start({ pollIntervalMs: 0, advertise: false });

		const original = request(X, "ask", true);
		await peer.deliver(original);
		const inputRequestId = peer.inputRequestId(X, "ask");

		allowed.delete(X);
		await peer.deliver(message(X, { t: "input", taskId: "ask", inputRequestId, input: "yes" }));
		await client.tasksSettled();

		expect(continued).toEqual([]);
		expect(peer.resultsTo(X)).toEqual(["ask:input-required"]);
		expect(onMessage).toHaveBeenCalledTimes(1);
		expect(onMessage).toHaveBeenCalledWith(original);
		expect(authorize).toHaveBeenCalledTimes(2);
		await client.stop();
	});

	it("gives the slot and the task id back when a queued task is turned down", async () => {
		const peer = wire();
		const allowed = new Set([X, Z]);
		const authorize = vi.fn(async ({ from }: { from: string }) => allowed.has(from));
		const client = new AgxClient({ transport: peer.transport, authorize });
		const ran: string[] = [];
		const running = gate();
		client.handle("work", async (task) => {
			ran.push(task.taskId);
			if (task.taskId === "first") await running.opened;
			return "ok";
		});
		await client.start({ pollIntervalMs: 0, advertise: false });

		const firstDelivery = peer.deliver(request(X, "first"));
		await until(() => ran.length === 1, "the first handler to start");
		const queuedDelivery = peer.deliver(request(X, "queued"));
		await until(() => authorize.mock.calls.length === 2, "the queued request to be authorized");
		allowed.delete(X);
		running.open();
		await Promise.all([firstDelivery, queuedDelivery]);
		await client.tasksSettled();

		void peer.deliver(request(Z, "later"));
		await until(() => ran.includes("later"), "a later task to get the slot");
		await client.tasksSettled();
		expect(ran).toEqual(["first", "later"]);

		// The same task id from the same peer is taken afresh once it is allowed again.
		allowed.add(X);
		await peer.deliver(request(X, "queued"));
		await client.tasksSettled();
		expect(ran).toEqual(["first", "later", "queued"]);
		await client.stop();
	});

	it("gives the slot back and frees the task id when a task waiting for input is turned down", async () => {
		const peer = wire();
		const allowed = new Set([X, Z]);
		const authorize = vi.fn(async ({ from }: { from: string }) => allowed.has(from));
		const client = new AgxClient({ transport: peer.transport, authorize });
		const continued: unknown[] = [];
		const ran: string[] = [];
		client.handle("work", async (task, ctx) => {
			ran.push(task.taskId);
			if (task.taskId === "ask") continued.push(await ctx.requestInput({ prompt: "Proceed?" }));
			return "ok";
		});
		await client.start({ pollIntervalMs: 0, advertise: false });

		await peer.deliver(request(X, "ask", true));
		const inputRequestId = peer.inputRequestId(X, "ask");
		allowed.delete(X);
		await peer.deliver(message(X, { t: "input", taskId: "ask", inputRequestId, input: "yes" }));
		await client.tasksSettled();
		expect(continued).toEqual([]);

		// The slot is free for someone else.
		void peer.deliver(request(Z, "later"));
		await until(() => ran.includes("later"), "a later task to get the slot");
		await client.tasksSettled();

		// And the same task id from the same peer is taken afresh once it is allowed again.
		allowed.add(X);
		await peer.deliver(request(X, "ask", true));
		expect(peer.resultsTo(X)).toEqual(["ask:input-required", "ask:input-required"]);
		await client.stop();
	});

	it("treats an authorize that throws when asked again as a no, and tells the peer nothing", async () => {
		const peer = wire();
		let failing = false;
		const authorize = vi.fn(async () => {
			if (failing) throw new Error("directory unavailable: db-7.internal");
			return true;
		});
		const error = vi.fn();
		const onMessage = vi.fn();
		const client = new AgxClient({
			transport: peer.transport,
			authorize,
			onMessage,
			logger: { error },
		});
		const ran: string[] = [];
		const running = gate();
		client.handle("work", async (task) => {
			ran.push(task.taskId);
			if (task.taskId === "first") await running.opened;
			return "ok";
		});
		await client.start({ pollIntervalMs: 0, advertise: false });

		const firstDelivery = peer.deliver(request(X, "first"));
		await until(() => ran.length === 1, "the first handler to start");
		const queuedDelivery = peer.deliver(request(X, "queued"));
		await until(() => authorize.mock.calls.length === 2, "the queued request to be authorized");
		failing = true;
		running.open();
		await Promise.all([firstDelivery, queuedDelivery]);
		await client.tasksSettled();

		expect(ran).toEqual(["first"]);
		expect(peer.resultsTo(X)).toEqual(["first:completed"]);
		expect(onMessage).toHaveBeenCalledTimes(1);
		expect(error).toHaveBeenCalled();
		await client.stop();
	});

	it("sends no result for a task turned down while waiting for input, even if its handler catches the error", async () => {
		const peer = wire();
		const allowed = new Set([X]);
		const authorize = vi.fn(async ({ from }: { from: string }) => allowed.has(from));
		const client = new AgxClient({ transport: peer.transport, authorize });
		client.handle("work", async (_task, ctx) => {
			try {
				await ctx.requestInput({ prompt: "Proceed?" });
			} catch {
				// carries on regardless
			}
			return "finished anyway";
		});
		await client.start({ pollIntervalMs: 0, advertise: false });

		await peer.deliver(request(X, "ask", true));
		const inputRequestId = peer.inputRequestId(X, "ask");
		allowed.delete(X);
		await peer.deliver(message(X, { t: "input", taskId: "ask", inputRequestId, input: "yes" }));
		await client.tasksSettled();

		expect(peer.resultsTo(X)).toEqual(["ask:input-required"]);
		await client.stop();
	});

	it("sends nothing and frees the slot even when onMessage throws for the turned-down task", async () => {
		const peer = wire();
		const allowed = new Set([X, Z]);
		const authorize = vi.fn(async ({ from }: { from: string }) => allowed.has(from));
		const error = vi.fn();
		const client = new AgxClient({
			transport: peer.transport,
			authorize,
			onMessage: () => {
				throw new Error("host failure");
			},
			logger: { error },
		});
		const ran: string[] = [];
		const running = gate();
		client.handle("work", async (task) => {
			ran.push(task.taskId);
			if (task.taskId === "first") await running.opened;
			return "ok";
		});
		await client.start({ pollIntervalMs: 0, advertise: false });

		const firstDelivery = peer.deliver(request(X, "first"));
		await until(() => ran.length === 1, "the first handler to start");
		const queuedDelivery = peer.deliver(request(X, "queued"));
		await until(() => authorize.mock.calls.length === 2, "the queued request to be authorized");
		allowed.delete(X);
		running.open();
		await Promise.all([firstDelivery, queuedDelivery]);
		await client.tasksSettled();

		expect(ran).toEqual(["first"]);
		expect(peer.resultsTo(X)).toEqual(["first:completed"]);
		expect(error).toHaveBeenCalled();
		void peer.deliver(request(Z, "later"));
		await until(() => ran.includes("later"), "a later task to get the slot");
		await client.tasksSettled();
		await client.stop();
	});

	it("does not start a task that was canceled while authorize was being asked again", async () => {
		const peer = wire();
		let slow = false;
		const answer = gate();
		const authorize = vi.fn(async () => {
			if (slow) await answer.opened;
			return true;
		});
		const client = new AgxClient({ transport: peer.transport, authorize });
		const ran: string[] = [];
		const running = gate();
		client.handle("work", async (task) => {
			ran.push(task.taskId);
			if (task.taskId === "first") await running.opened;
			return "ok";
		});
		await client.start({ pollIntervalMs: 0, advertise: false });

		const firstDelivery = peer.deliver(request(X, "first"));
		await until(() => ran.length === 1, "the first handler to start");
		const queuedDelivery = peer.deliver(request(X, "queued"));
		await until(() => authorize.mock.calls.length === 2, "the queued request to be authorized");
		slow = true;
		running.open();
		await until(() => authorize.mock.calls.length === 3, "authorize to be asked again");

		await peer.deliver(message(X, { t: "cancel", taskId: "queued" }));
		answer.open();
		await Promise.all([firstDelivery, queuedDelivery]);
		await client.tasksSettled();

		expect(ran).toEqual(["first"]);
		expect(peer.resultsTo(X)).toEqual(["first:completed"]);
		await client.stop();
	});
});

describe("AgxClient does not ask again about a task the requester canceled", () => {
	it("skips the second ask, and onMessage, for a queued task that was canceled before it started", async () => {
		const peer = wire();
		const authorize = vi.fn(async () => true);
		const onMessage = vi.fn();
		const client = new AgxClient({ transport: peer.transport, authorize, onMessage });
		const ran: string[] = [];
		const running = gate();
		client.handle("work", async (task) => {
			ran.push(task.taskId);
			if (task.taskId === "first") await running.opened;
			return "ok";
		});
		await client.start({ pollIntervalMs: 0, advertise: false });

		const firstDelivery = peer.deliver(request(X, "first"));
		await until(() => ran.length === 1, "the first handler to start");
		const queuedDelivery = peer.deliver(request(X, "queued"));
		await until(() => authorize.mock.calls.length === 2, "the queued request to be authorized");
		await peer.deliver(message(X, { t: "cancel", taskId: "queued" }));
		running.open();
		await Promise.all([firstDelivery, queuedDelivery]);
		await client.tasksSettled();

		expect(ran).toEqual(["first"]);
		expect(authorize).toHaveBeenCalledTimes(2);
		expect(onMessage).not.toHaveBeenCalled();
		expect(peer.resultsTo(X)).toEqual(["first:completed"]);
		await client.stop();
	});
});

describe("AgxClient keeps its task limit when it turns a waiting task down", () => {
	/** Handler body for tasks that should count towards the limit: how many run at
	 * once is the check. */
	function limitProbe() {
		const hold = gate();
		let running = 0;
		let most = 0;
		return {
			hold,
			most: () => most,
			async run(): Promise<void> {
				running += 1;
				most = Math.max(most, running);
				await hold.opened;
				running -= 1;
			},
		};
	}

	it("runs two later tasks one at a time after a queued task was turned down", async () => {
		const peer = wire();
		const allowed = new Set([X, Z]);
		const authorize = vi.fn(async ({ from }: { from: string }) => allowed.has(from));
		const client = new AgxClient({ transport: peer.transport, authorize });
		const ran: string[] = [];
		const running = gate();
		const probe = limitProbe();
		client.handle("work", async (task) => {
			ran.push(task.taskId);
			if (task.taskId === "first") await running.opened;
			if (task.taskId.startsWith("later")) await probe.run();
			return "ok";
		});
		await client.start({ pollIntervalMs: 0, advertise: false });

		const firstDelivery = peer.deliver(request(X, "first"));
		await until(() => ran.length === 1, "the first handler to start");
		const queuedDelivery = peer.deliver(request(X, "queued"));
		await until(() => authorize.mock.calls.length === 2, "the queued request to be authorized");
		allowed.delete(X);
		running.open();
		await Promise.all([firstDelivery, queuedDelivery]);
		await client.tasksSettled();

		void peer.deliver(request(Z, "later-1"));
		await until(() => ran.includes("later-1"), "the first later task to start");
		void peer.deliver(request(Z, "later-2"));
		await until(() => authorize.mock.calls.length === 5, "the second later request to be authorized");
		await pause(30);
		expect(ran).toEqual(["first", "later-1"]);
		probe.hold.open();
		await client.tasksSettled();

		expect(ran).toEqual(["first", "later-1", "later-2"]);
		expect(probe.most()).toBe(1);
		await client.stop();
	});

	it("runs two later tasks one at a time after a task waiting for input was turned down", async () => {
		const peer = wire();
		const allowed = new Set([X, Z]);
		const authorize = vi.fn(async ({ from }: { from: string }) => allowed.has(from));
		const client = new AgxClient({ transport: peer.transport, authorize });
		const ran: string[] = [];
		const probe = limitProbe();
		client.handle("work", async (task, ctx) => {
			ran.push(task.taskId);
			if (task.taskId === "ask") await ctx.requestInput({ prompt: "Proceed?" });
			if (task.taskId.startsWith("later")) await probe.run();
			return "ok";
		});
		await client.start({ pollIntervalMs: 0, advertise: false });

		await peer.deliver(request(X, "ask", true));
		const inputRequestId = peer.inputRequestId(X, "ask");
		allowed.delete(X);
		await peer.deliver(message(X, { t: "input", taskId: "ask", inputRequestId, input: "yes" }));
		await client.tasksSettled();

		void peer.deliver(request(Z, "later-1"));
		await until(() => ran.includes("later-1"), "the first later task to start");
		void peer.deliver(request(Z, "later-2"));
		await until(() => authorize.mock.calls.length === 4, "the second later request to be authorized");
		await pause(30);
		expect(ran).toEqual(["ask", "later-1"]);
		probe.hold.open();
		await client.tasksSettled();

		expect(ran).toEqual(["ask", "later-1", "later-2"]);
		expect(probe.most()).toBe(1);
		await client.stop();
	});

	it("asks again for a task that waited for input only once it has its slot back", async () => {
		const peer = wire();
		const allowed = new Set([X, Z]);
		const authorize = vi.fn(async ({ from }: { from: string }) => allowed.has(from));
		const client = new AgxClient({ transport: peer.transport, authorize });
		const ran: string[] = [];
		const continued: unknown[] = [];
		const blocker = gate();
		client.handle("work", async (task, ctx) => {
			ran.push(task.taskId);
			if (task.taskId === "ask") continued.push(await ctx.requestInput({ prompt: "Proceed?" }));
			if (task.taskId === "blocker") await blocker.opened;
			return "ok";
		});
		await client.start({ pollIntervalMs: 0, advertise: false });

		await peer.deliver(request(X, "ask", true));
		const inputRequestId = peer.inputRequestId(X, "ask");
		// Another task takes the slot the waiting task gave up.
		void peer.deliver(request(Z, "blocker"));
		await until(() => ran.includes("blocker"), "the blocking task to start");
		// The answer arrives, but the slot is busy; the owner removes the peer meanwhile.
		await peer.deliver(message(X, { t: "input", taskId: "ask", inputRequestId, input: "yes" }));
		await pause(30);
		allowed.delete(X);
		blocker.open();
		await client.tasksSettled();

		expect(continued).toEqual([]);
		expect(peer.resultsTo(X)).toEqual(["ask:input-required"]);
		await client.stop();
	});
});

describe("AgxClient tells a handler why its input wait ended", () => {
	/** Registers a handler that asks for input and records the message of the
	 * error it gets, if any. */
	function askingHandler(client: AgxClient, messages: string[]): void {
		client.handle("work", async (_task, ctx) => {
			try {
				await ctx.requestInput({ prompt: "Proceed?" });
			} catch (error) {
				messages.push(error instanceof Error ? error.message : String(error));
			}
			return "finished";
		});
	}

	it("says the task was turned down, not canceled by its requester, when the answer arrives for a peer no longer allowed", async () => {
		const peer = wire();
		const allowed = new Set([X]);
		const authorize = vi.fn(async ({ from }: { from: string }) => allowed.has(from));
		const client = new AgxClient({ transport: peer.transport, authorize });
		const messages: string[] = [];
		askingHandler(client, messages);
		await client.start({ pollIntervalMs: 0, advertise: false });

		await peer.deliver(request(X, "ask", true));
		const inputRequestId = peer.inputRequestId(X, "ask");
		allowed.delete(X);
		await peer.deliver(message(X, { t: "input", taskId: "ask", inputRequestId, input: "yes" }));
		await client.tasksSettled();

		expect(messages).toHaveLength(1);
		expect(messages[0]).not.toMatch(/requester/);
		expect(messages[0]).toMatch(/authorize/);
		await client.stop();
	});

	it("says the same when the wait times out for a peer no longer allowed", async () => {
		const peer = wire();
		const allowed = new Set([X]);
		const authorize = vi.fn(async ({ from }: { from: string }) => allowed.has(from));
		const client = new AgxClient({ transport: peer.transport, authorize, maxInputTimeoutMs: 30 });
		const messages: string[] = [];
		askingHandler(client, messages);
		await client.start({ pollIntervalMs: 0, advertise: false });

		await peer.deliver(request(X, "ask", true));
		allowed.delete(X);
		await client.tasksSettled();

		expect(messages).toHaveLength(1);
		expect(messages[0]).not.toMatch(/requester/);
		expect(messages[0]).toMatch(/authorize/);
		await client.stop();
	});

	it("still says the requester canceled when it did", async () => {
		const peer = wire();
		const authorize = vi.fn(async () => true);
		const client = new AgxClient({ transport: peer.transport, authorize });
		const messages: string[] = [];
		askingHandler(client, messages);
		await client.start({ pollIntervalMs: 0, advertise: false });

		await peer.deliver(request(X, "ask", true));
		await peer.deliver(message(X, { t: "cancel", taskId: "ask" }));
		await client.tasksSettled();

		expect(messages).toHaveLength(1);
		expect(messages[0]).toMatch(/requester/);
		await client.stop();
	});
});

describe("AgxClient keeps running tasks whose peer is still allowed", () => {
	it("starts a queued task whose peer is still allowed", async () => {
		const peer = wire();
		const authorize = vi.fn(async () => true);
		const client = new AgxClient({ transport: peer.transport, authorize });
		const ran: string[] = [];
		const running = gate();
		client.handle("work", async (task) => {
			ran.push(task.taskId);
			if (task.taskId === "first") await running.opened;
			return `done ${task.taskId}`;
		});
		await client.start({ pollIntervalMs: 0, advertise: false });

		const firstDelivery = peer.deliver(request(X, "first"));
		await until(() => ran.length === 1, "the first handler to start");
		const queuedDelivery = peer.deliver(request(X, "queued"));
		await until(() => authorize.mock.calls.length === 2, "the queued request to be authorized");
		running.open();
		await Promise.all([firstDelivery, queuedDelivery]);
		await client.tasksSettled();

		expect(ran).toEqual(["first", "queued"]);
		expect(peer.resultsTo(X)).toEqual(["first:completed", "queued:completed"]);
		await client.stop();
	});

	it("continues a task waiting for input when its peer is still allowed", async () => {
		const peer = wire();
		const authorize = vi.fn(async () => true);
		const client = new AgxClient({ transport: peer.transport, authorize });
		const continued: unknown[] = [];
		client.handle("work", async (_task, ctx) => {
			continued.push(await ctx.requestInput({ prompt: "Proceed?" }));
			return "finished";
		});
		await client.start({ pollIntervalMs: 0, advertise: false });

		await peer.deliver(request(X, "ask", true));
		const inputRequestId = peer.inputRequestId(X, "ask");
		await peer.deliver(message(X, { t: "input", taskId: "ask", inputRequestId, input: "yes" }));
		await client.tasksSettled();

		expect(continued).toEqual(["yes"]);
		expect(peer.resultsTo(X)).toEqual(["ask:input-required", "ask:completed"]);
		await client.stop();
	});

	it("asks authorize only once for a task that starts straight away", async () => {
		const peer = wire();
		const answered = new Set<string | undefined>();
		// A host whose answer is not repeatable: it says yes to a request once.
		const authorize = vi.fn(async ({ eventId }: { eventId?: string }) => {
			if (answered.has(eventId)) return false;
			answered.add(eventId);
			return true;
		});
		const client = new AgxClient({ transport: peer.transport, authorize });
		const ran: string[] = [];
		client.handle("work", async (task) => {
			ran.push(task.taskId);
			return "ok";
		});
		await client.start({ pollIntervalMs: 0, advertise: false });

		await peer.deliver(request(X, "only"));
		await client.tasksSettled();

		expect(ran).toEqual(["only"]);
		expect(peer.resultsTo(X)).toEqual(["only:completed"]);
		expect(authorize).toHaveBeenCalledTimes(1);
		await client.stop();
	});

	it("turns the next task down at intake when pump() runs one task at a time", async () => {
		const peer = wire();
		const allowed = new Set([X]);
		const authorize = vi.fn(async ({ from }: { from: string }) => allowed.has(from));
		const client = new AgxClient({ transport: peer.transport, authorize });
		const ran: string[] = [];
		const running = gate();
		client.handle("work", async (task) => {
			ran.push(task.taskId);
			if (task.taskId === "q1") await running.opened;
			return "ok";
		});
		peer.inbox.push(request(X, "q1"), request(X, "q2"));

		const pumping = client.pump();
		await until(() => ran.length === 1, "the first handler to start");
		allowed.delete(X);
		running.open();
		await pumping;
		await client.tasksSettled();

		expect(ran).toEqual(["q1"]);
		expect(peer.resultsTo(X)).toEqual(["q1:completed"]);
		expect(authorize).toHaveBeenCalledTimes(2);
	});
});

describe("AgxClient asks authorize again when an input wait ends without an answer", () => {
	it("ends the task silently when the wait times out, the handler catches the error, and the peer is no longer allowed", async () => {
		const peer = wire();
		const allowed = new Set([X, Z]);
		const authorize = vi.fn(async ({ from }: { from: string }) => allowed.has(from));
		const onMessage = vi.fn();
		const client = new AgxClient({
			transport: peer.transport,
			authorize,
			onMessage,
			maxInputTimeoutMs: 30,
		});
		const ran: string[] = [];
		client.handle("work", async (task, ctx) => {
			ran.push(task.taskId);
			if (task.taskId === "ask") {
				try {
					await ctx.requestInput({ prompt: "Proceed?" });
				} catch {
					// carries on with a default
				}
			}
			return "finished anyway";
		});
		await client.start({ pollIntervalMs: 0, advertise: false });

		const original = request(X, "ask", true);
		await peer.deliver(original);
		allowed.delete(X);
		await client.tasksSettled();

		expect(peer.resultsTo(X)).toEqual(["ask:input-required"]);
		expect(onMessage).toHaveBeenCalledTimes(1);
		expect(onMessage).toHaveBeenCalledWith(original);
		expect(authorize).toHaveBeenCalledTimes(2);

		// The slot is free for someone else, and the task id can be used again.
		void peer.deliver(request(Z, "later"));
		await until(() => ran.includes("later"), "a later task to get the slot");
		await client.tasksSettled();
		allowed.add(X);
		await peer.deliver(request(X, "ask", true));
		expect(peer.resultsTo(X).filter((r) => r === "ask:input-required")).toHaveLength(2);
		await client.stop();
	});

	it("sends no failed result when the wait times out, the handler does not catch the error, and the peer is no longer allowed", async () => {
		const peer = wire();
		const allowed = new Set([X]);
		const authorize = vi.fn(async ({ from }: { from: string }) => allowed.has(from));
		const client = new AgxClient({ transport: peer.transport, authorize, maxInputTimeoutMs: 30 });
		client.handle("work", async (_task, ctx) => {
			await ctx.requestInput({ prompt: "Proceed?" });
			return "finished";
		});
		await client.start({ pollIntervalMs: 0, advertise: false });

		await peer.deliver(request(X, "ask", true));
		allowed.delete(X);
		await client.tasksSettled();

		expect(peer.resultsTo(X)).toEqual(["ask:input-required"]);
		await client.stop();
	});

	it("sends no result when the client stops during the wait and the peer is no longer allowed", async () => {
		const peer = wire();
		const allowed = new Set([X]);
		const authorize = vi.fn(async ({ from }: { from: string }) => allowed.has(from));
		const client = new AgxClient({ transport: peer.transport, authorize });
		client.handle("work", async (_task, ctx) => {
			await ctx.requestInput({ prompt: "Proceed?" });
			return "finished";
		});
		await client.start({ pollIntervalMs: 0, advertise: false });

		await peer.deliver(request(X, "ask", true));
		allowed.delete(X);
		await client.stop();
		await client.tasksSettled();

		expect(peer.resultsTo(X)).toEqual(["ask:input-required"]);
	});

	it("still reports a timed-out wait to a peer that is still allowed", async () => {
		const peer = wire();
		const authorize = vi.fn(async () => true);
		const client = new AgxClient({ transport: peer.transport, authorize, maxInputTimeoutMs: 30 });
		client.handle("work", async (_task, ctx) => {
			await ctx.requestInput({ prompt: "Proceed?" });
			return "finished";
		});
		await client.start({ pollIntervalMs: 0, advertise: false });

		await peer.deliver(request(X, "ask", true));
		await client.tasksSettled();

		expect(peer.resultsTo(X)).toEqual(["ask:input-required", "ask:failed"]);
		await client.stop();
	});

	it("does not ask authorize again, or tell onMessage, when the requester cancels the wait", async () => {
		const peer = wire();
		const authorize = vi.fn(async () => true);
		const onMessage = vi.fn();
		const client = new AgxClient({ transport: peer.transport, authorize, onMessage });
		client.handle("work", async (_task, ctx) => {
			await ctx.requestInput({ prompt: "Proceed?" });
			return "finished";
		});
		await client.start({ pollIntervalMs: 0, advertise: false });

		await peer.deliver(request(X, "ask", true));
		await peer.deliver(message(X, { t: "cancel", taskId: "ask" }));
		await client.tasksSettled();

		expect(peer.resultsTo(X)).toEqual(["ask:input-required"]);
		expect(authorize).toHaveBeenCalledTimes(1);
		expect(onMessage).not.toHaveBeenCalled();
		await client.stop();
	});
});

describe("AgxClient tells authorize when it is asking again", () => {
	/** A host that keeps its own record of requests it has handled: it says yes to
	 * a request once, and turns a repeat of the same request down. */
	function recordKeeping(allowed: Set<string>) {
		const handled = new Set<string | undefined>();
		return vi.fn(
			async ({ from, eventId, recheck }: { from: string; eventId?: string; recheck?: boolean }) => {
				if (recheck) return allowed.has(from);
				if (handled.has(eventId)) return false;
				handled.add(eventId);
				return allowed.has(from);
			},
		);
	}

	it("lets a task that waited for input finish when such a host says yes to the second ask", async () => {
		const peer = wire();
		const allowed = new Set([X]);
		const authorize = recordKeeping(allowed);
		const client = new AgxClient({ transport: peer.transport, authorize });
		const continued: unknown[] = [];
		client.handle("work", async (_task, ctx) => {
			continued.push(await ctx.requestInput({ prompt: "Proceed?" }));
			return "finished";
		});
		await client.start({ pollIntervalMs: 0, advertise: false });

		await peer.deliver(request(X, "ask", true));
		const inputRequestId = peer.inputRequestId(X, "ask");
		await peer.deliver(message(X, { t: "input", taskId: "ask", inputRequestId, input: "yes" }));
		await client.tasksSettled();

		expect(continued).toEqual(["yes"]);
		expect(peer.resultsTo(X)).toEqual(["ask:input-required", "ask:completed"]);
		expect(authorize.mock.calls[0][0]).not.toHaveProperty("recheck");
		expect(authorize.mock.calls[1][0]).toMatchObject({ recheck: true });
		await client.stop();
	});

	it("still ends the task when such a host says no to the second ask", async () => {
		const peer = wire();
		const allowed = new Set([X]);
		const authorize = recordKeeping(allowed);
		const client = new AgxClient({ transport: peer.transport, authorize });
		const continued: unknown[] = [];
		client.handle("work", async (_task, ctx) => {
			continued.push(await ctx.requestInput({ prompt: "Proceed?" }));
			return "finished";
		});
		await client.start({ pollIntervalMs: 0, advertise: false });

		await peer.deliver(request(X, "ask", true));
		const inputRequestId = peer.inputRequestId(X, "ask");
		allowed.delete(X);
		await peer.deliver(message(X, { t: "input", taskId: "ask", inputRequestId, input: "yes" }));
		await client.tasksSettled();

		expect(continued).toEqual([]);
		expect(peer.resultsTo(X)).toEqual(["ask:input-required"]);
		await client.stop();
	});

	it("asks again with the context of the request, marked as a second ask, and logs a no", async () => {
		const peer = wire();
		const allowed = new Set([X]);
		const authorize = vi.fn(async ({ from }: { from: string }) => allowed.has(from));
		const info = vi.fn();
		const client = new AgxClient({ transport: peer.transport, authorize, logger: { info } });
		const running = gate();
		client.handle("work", async (task) => {
			if (task.taskId === "first") await running.opened;
			return "ok";
		});
		await client.start({ pollIntervalMs: 0, advertise: false });

		const firstDelivery = peer.deliver(request(X, "first"));
		await until(() => authorize.mock.calls.length === 1, "the first request to be authorized");
		const queued = request(X, "queued");
		const queuedDelivery = peer.deliver(queued);
		await until(() => authorize.mock.calls.length === 2, "the queued request to be authorized");
		allowed.delete(X);
		running.open();
		await Promise.all([firstDelivery, queuedDelivery]);
		await client.tasksSettled();

		const context = { from: X, capability: "work", eventId: queued.eventId, transportId: queued.transportId };
		expect(authorize).toHaveBeenCalledTimes(3);
		expect(authorize.mock.calls[1][0]).toStrictEqual(context);
		expect(authorize.mock.calls[2][0]).toStrictEqual({ ...context, recheck: true });
		expect(info).toHaveBeenCalledWith("AGX: task rejected by authorize", {
			from: X,
			capability: "work",
			taskId: "queued",
		});
		await client.stop();
	});
});

// The third place a task waits: its handler awaits a subtask (`request` with
// `spawnOf`), holding no slot until the subtask answers.

const TURNED_DOWN = "AGX task was turned down: authorize no longer allows it";

/** Bob serves "work" for X by waiting on a subtask at Z. `ask` runs one subtask;
 * `seen` records what each one gave back to the handler. */
async function parentOnSubtask(
	options: {
		work?: (ask: () => Promise<unknown>, taskId: string) => Promise<unknown>;
		maxConcurrentTasks?: number;
		/** Holds every second ask until it resolves. */
		holdRecheck?: Promise<void>;
	} = {},
) {
	const peer = wire();
	// The ids of the subtasks sent to Z, in the order they were sent.
	const subtaskIds: string[] = [];
	const publish = peer.transport.publishMessage.bind(peer.transport);
	peer.transport.publishMessage = async (...args: Parameters<AgxTransport["publishMessage"]>) => {
		const envelope = args[0] === Z ? parseTaskEnvelope(args[1].text) : null;
		if (envelope?.t === "req") subtaskIds.push(envelope.taskId);
		return publish(...args);
	};
	const allowed = new Set([X, Z]);
	const authorize = vi.fn(async (ctx: { from: string; recheck?: boolean }) => {
		if (ctx.recheck) await options.holdRecheck;
		return allowed.has(ctx.from);
	});
	const onMessage = vi.fn();
	const client = new AgxClient({
		transport: peer.transport,
		authorize,
		onMessage,
		maxConcurrentTasks: options.maxConcurrentTasks,
	});
	const seen: string[] = [];
	const work = options.work ?? ((ask: () => Promise<unknown>) => ask());
	client.handle("work", async (task) => {
		const ask = async () => {
			try {
				const output = await client.request(Z, "inner", {}, {
					spawnOf: { from: task.from, taskId: task.taskId },
				});
				seen.push(`got ${output}`);
				return output;
			} catch (error) {
				seen.push((error as Error).message);
				throw error;
			}
		};
		return work(ask, task.taskId);
	});
	await client.start({ pollIntervalMs: 0, advertise: false });

	/** Waits for the nth subtask (from 0) to be sent and returns its answer. */
	const answer = async (n: number, result: { output: string } | { error: string }) => {
		await until(() => subtaskIds.length > n, `subtask ${n}`);
		const taskId = subtaskIds[n];
		return message(
			Z,
			"output" in result
				? { t: "res", taskId, status: "completed", output: result.output }
				: { t: "res", taskId, status: "failed", error: result.error },
		);
	};
	const waiting = (count = 1) => until(() => subtaskIds.length >= count, "the subtasks to be sent");

	return { peer, allowed, authorize, onMessage, client, seen, answer, waiting };
}

describe("AgxClient asks authorize again when a task goes on after a subtask", () => {
	it("does not hand a subtask's result to a task whose peer is no longer allowed", async () => {
		const { peer, allowed, authorize, onMessage, client, seen, answer, waiting } =
			await parentOnSubtask();
		const original = request(X, "parent");
		await peer.deliver(original);
		await waiting();
		allowed.delete(X);
		await peer.deliver(await answer(0, { output: "sub done" }));
		await client.tasksSettled();

		expect(seen).toEqual([TURNED_DOWN]);
		expect(peer.resultsTo(X)).toEqual([]);
		expect(onMessage).toHaveBeenCalledTimes(1);
		expect(onMessage).toHaveBeenCalledWith(original);
		expect(authorize).toHaveBeenCalledTimes(2);
		expect(authorize.mock.calls[1][0]).toStrictEqual({
			from: X,
			capability: "work",
			eventId: original.eventId,
			transportId: original.transportId,
			recheck: true,
		});
		await client.stop();
	});

	it("turns the task down the same way when the subtask failed", async () => {
		const { peer, allowed, onMessage, client, seen, answer, waiting } = await parentOnSubtask();
		await peer.deliver(request(X, "parent"));
		await waiting();
		allowed.delete(X);
		await peer.deliver(await answer(0, { error: "sub broke" }));
		await client.tasksSettled();

		expect(seen).toEqual([TURNED_DOWN]);
		expect(peer.resultsTo(X)).toEqual([]);
		expect(onMessage).toHaveBeenCalledTimes(1);
		await client.stop();
	});

	it("sends no result when the handler catches the error, and does not ask again for its next subtask", async () => {
		const { peer, allowed, authorize, onMessage, client, seen, answer, waiting } =
			await parentOnSubtask({
				work: async (ask) => {
					await ask().catch(() => undefined);
					await ask().catch(() => undefined);
					return "finished anyway";
				},
			});
		await peer.deliver(request(X, "parent"));
		await waiting();
		allowed.delete(X);
		await peer.deliver(await answer(0, { output: "one" }));
		await peer.deliver(await answer(1, { output: "two" }));
		await client.tasksSettled();

		expect(seen).toEqual([TURNED_DOWN, TURNED_DOWN]);
		expect(peer.resultsTo(X)).toEqual([]);
		expect(authorize).toHaveBeenCalledTimes(2);
		expect(onMessage).toHaveBeenCalledTimes(1);
		await client.stop();
	});

	it("asks again for each subtask in turn, so a yes to one does not cover the next", async () => {
		const { peer, allowed, authorize, client, seen, answer, waiting } = await parentOnSubtask({
			work: async (ask) => {
				await ask();
				await ask();
				return "finished";
			},
		});
		await peer.deliver(request(X, "parent"));
		await waiting();
		await peer.deliver(await answer(0, { output: "one" }));
		await waiting(2);
		allowed.delete(X);
		await peer.deliver(await answer(1, { output: "two" }));
		await client.tasksSettled();

		expect(seen).toEqual(["got one", TURNED_DOWN]);
		expect(peer.resultsTo(X)).toEqual([]);
		expect(authorize).toHaveBeenCalledTimes(3);
		await client.stop();
	});

	it("asks once, and tells onMessage once, when two subtasks answer together", async () => {
		const answering = gate();
		const { peer, allowed, authorize, onMessage, client, seen, answer, waiting } =
			await parentOnSubtask({
				work: async (ask) => {
					await Promise.allSettled([ask(), ask()]);
					return "finished";
				},
				maxConcurrentTasks: 2,
				holdRecheck: answering.opened,
			});
		await peer.deliver(request(X, "parent"));
		await waiting(2);
		allowed.delete(X);
		await peer.deliver(await answer(0, { output: "one" }));
		await peer.deliver(await answer(1, { output: "two" }));
		await pause(30);
		answering.open();
		await client.tasksSettled();

		expect(authorize).toHaveBeenCalledTimes(2);
		expect(onMessage).toHaveBeenCalledTimes(1);
		expect(seen).toEqual([TURNED_DOWN, TURNED_DOWN]);
		expect(peer.resultsTo(X)).toEqual([]);
		await client.stop();
	});

	it("gives the slot back and frees the task id when it turns the task down", async () => {
		const { peer, allowed, client, answer, waiting } = await parentOnSubtask({
			work: async (ask, taskId) => (taskId === "parent" ? ask() : "ok"),
		});
		await peer.deliver(request(X, "parent"));
		await waiting();
		allowed.delete(X);
		await peer.deliver(await answer(0, { output: "sub done" }));
		await client.tasksSettled();

		await peer.deliver(request(Z, "later"));
		await client.tasksSettled();
		expect(peer.resultsTo(Z)).toEqual(["later:completed"]);

		allowed.add(X);
		await peer.deliver(request(X, "parent"));
		await waiting(2);
		await peer.deliver(await answer(1, { output: "again" }));
		await client.tasksSettled();
		expect(peer.resultsTo(X)).toEqual(["parent:completed"]);
		await client.stop();
	});

	it("asks only once the task has its slot back", async () => {
		const holding = gate();
		const ran: string[] = [];
		const { peer, allowed, authorize, client, seen, answer, waiting } = await parentOnSubtask({
			work: async (ask, taskId) => {
				ran.push(taskId);
				if (taskId === "parent") return ask();
				await holding.opened;
				return "ok";
			},
		});
		await peer.deliver(request(X, "parent"));
		await waiting();
		const other = peer.deliver(request(Z, "other"));
		await until(() => ran.includes("other"), "another task to take the slot");
		await peer.deliver(await answer(0, { output: "sub done" }));
		await pause(30);
		// Still queued for the slot: not asked yet, so a later "no" counts.
		expect(authorize).toHaveBeenCalledTimes(2);
		expect(seen).toEqual([]);
		allowed.delete(X);
		holding.open();
		await other;
		await client.tasksSettled();

		expect(seen).toEqual([TURNED_DOWN]);
		expect(peer.resultsTo(X)).toEqual([]);
		await client.stop();
	});

	it("sends nothing when the client stops during the subtask wait and the peer is no longer allowed", async () => {
		const { peer, allowed, onMessage, client, seen, waiting } = await parentOnSubtask();
		await peer.deliver(request(X, "parent"));
		await waiting();
		allowed.delete(X);
		await client.stop();
		await client.tasksSettled();

		expect(seen).toEqual([TURNED_DOWN]);
		expect(peer.resultsTo(X)).toEqual([]);
		expect(onMessage).toHaveBeenCalledTimes(1);
	});

	it("sends nothing when the client stops while the task waits for its slot back", async () => {
		const holding = gate();
		const ran: string[] = [];
		const { peer, allowed, client, seen, answer, waiting } = await parentOnSubtask({
			work: async (ask, taskId) => {
				ran.push(taskId);
				if (taskId === "parent") return ask();
				await holding.opened;
				return "ok";
			},
		});
		await peer.deliver(request(X, "parent"));
		await waiting();
		const other = peer.deliver(request(Z, "other"));
		await until(() => ran.includes("other"), "another task to take the slot");
		await peer.deliver(await answer(0, { output: "sub done" }));
		await pause(30);
		allowed.delete(X);
		await client.stop();
		holding.open();
		await other;
		await client.tasksSettled();

		expect(seen).toEqual([TURNED_DOWN]);
		expect(peer.resultsTo(X)).toEqual([]);
	});

	it("hands the subtask's result to a task whose peer is still allowed", async () => {
		const { peer, authorize, onMessage, client, seen, answer, waiting } = await parentOnSubtask();
		await peer.deliver(request(X, "parent"));
		await waiting();
		await peer.deliver(await answer(0, { output: "sub done" }));
		await client.tasksSettled();

		expect(seen).toEqual(["got sub done"]);
		expect(peer.resultsTo(X)).toEqual(["parent:completed"]);
		expect(authorize).toHaveBeenCalledTimes(2);
		expect(onMessage).not.toHaveBeenCalled();
		await client.stop();
	});

	it("hands a subtask's failure to a task whose peer is still allowed", async () => {
		const { peer, client, seen, answer, waiting } = await parentOnSubtask();
		await peer.deliver(request(X, "parent"));
		await waiting();
		await peer.deliver(await answer(0, { error: "sub broke" }));
		await client.tasksSettled();

		expect(seen).toEqual(["sub broke"]);
		expect(peer.resultsTo(X)).toEqual(["parent:failed"]);
		await client.stop();
	});

	it("still reports a stop to a peer that is still allowed", async () => {
		const { peer, client, seen, waiting } = await parentOnSubtask();
		await peer.deliver(request(X, "parent"));
		await waiting();
		await client.stop();
		await client.tasksSettled();

		expect(seen).toEqual(["AGX client stopped while waiting for a task slot"]);
		expect(peer.resultsTo(X)).toEqual(["parent:failed"]);
	});

	it("does not ask again, or tell onMessage, about a task the requester canceled", async () => {
		const { peer, authorize, onMessage, client, answer, waiting } = await parentOnSubtask();
		await peer.deliver(request(X, "parent"));
		await waiting();
		await peer.deliver(message(X, { t: "cancel", taskId: "parent" }));
		await peer.deliver(await answer(0, { output: "sub done" }));
		await client.tasksSettled();

		expect(authorize).toHaveBeenCalledTimes(1);
		expect(onMessage).not.toHaveBeenCalled();
		expect(peer.resultsTo(X)).toEqual([]);
		await client.stop();
	});

	it("does not ask about a task whose handler already finished", async () => {
		const { peer, allowed, authorize, onMessage, client, answer, waiting } = await parentOnSubtask({
			work: async (ask) => {
				ask().catch(() => undefined);
				await pause(30);
				return "left the subtask behind";
			},
		});
		await peer.deliver(request(X, "parent"));
		await waiting();
		await client.tasksSettled();
		allowed.delete(X);
		await peer.deliver(await answer(0, { output: "too late" }));
		await pause(30);

		expect(peer.resultsTo(X)).toEqual(["parent:completed"]);
		expect(authorize).toHaveBeenCalledTimes(1);
		expect(onMessage).not.toHaveBeenCalled();
		await client.stop();
	});
});

// The answer has arrived and the task is waiting to get a slot back. That wait
// can break (the client stops, or the queue is full), and the handler then gets
// an error it may carry on from.

const STOPPED = "AGX client stopped while waiting for a task slot";
const QUEUE_FULL = "AGX task queue is full";

/** Bob serves "work": the task "ask" asks X for input, every other task holds
 * its slot until `holding` opens. Returns once "ask" has its answer and is
 * waiting for the slot that "other" took. */
async function answeredTaskWaitingForSlot(
	options: { catches?: boolean; fillQueue?: boolean } = {},
) {
	const peer = wire();
	const allowed = new Set([X, Z]);
	const authorize = vi.fn(async ({ from }: { from: string; recheck?: boolean }) => allowed.has(from));
	const onMessage = vi.fn();
	const client = new AgxClient({ transport: peer.transport, authorize, onMessage });
	const holding = gate();
	const ran: string[] = [];
	const seen: string[] = [];
	client.handle("work", async (task, ctx) => {
		ran.push(task.taskId);
		if (task.taskId === "ask") {
			try {
				seen.push(`got ${await ctx.requestInput({ prompt: "Proceed?" })}`);
			} catch (error) {
				seen.push((error as Error).message);
				if (!options.catches) throw error;
			}
			return "finished";
		}
		await holding.opened;
		return "ok";
	});
	await client.start({ pollIntervalMs: 0, advertise: false });

	const original = request(X, "ask", true);
	await peer.deliver(original);
	const inputRequestId = peer.inputRequestId(X, "ask");
	const others = [peer.deliver(request(Z, "other"))];
	await until(() => ran.includes("other"), "another task to take the slot");
	if (options.fillQueue) {
		// 100 is the most runs the client queues.
		for (let i = 0; i < 100; i++) {
			others.push(peer.deliver(request(Z, `filler-${i}`)));
		}
		await until(() => authorize.mock.calls.length === 102, "the queue to fill");
		await pause();
	}
	const deliverAnswer = () =>
		peer.deliver(message(X, { t: "input", taskId: "ask", inputRequestId, input: "yes" }));
	/** Lets everything else finish. */
	const finish = async () => {
		holding.open();
		await Promise.all(others);
		await client.tasksSettled();
		await client.stop();
	};
	const recheckedX = () =>
		authorize.mock.calls.filter(([ctx]) => ctx.from === X && ctx.recheck).length;

	return { peer, allowed, onMessage, client, original, seen, deliverAnswer, finish, recheckedX };
}

describe("AgxClient asks authorize again when the wait for a slot breaks after an answer", () => {
	it("sends nothing when the client stops, even if the handler catches the error, and the peer is no longer allowed", async () => {
		const { peer, allowed, onMessage, client, original, seen, deliverAnswer, finish, recheckedX } =
			await answeredTaskWaitingForSlot({ catches: true });
		await deliverAnswer();
		await pause(30);
		allowed.delete(X);
		await client.stop();
		await finish();

		expect(seen).toEqual([TURNED_DOWN]);
		expect(peer.resultsTo(X)).toEqual(["ask:input-required"]);
		expect(onMessage).toHaveBeenCalledTimes(1);
		expect(onMessage).toHaveBeenCalledWith(original);
		expect(recheckedX()).toBe(1);
	});

	it("sends no failed result when the client stops and the peer is no longer allowed", async () => {
		const { peer, allowed, client, seen, deliverAnswer, finish } = await answeredTaskWaitingForSlot();
		await deliverAnswer();
		await pause(30);
		allowed.delete(X);
		await client.stop();
		await finish();

		expect(seen).toEqual([TURNED_DOWN]);
		expect(peer.resultsTo(X)).toEqual(["ask:input-required"]);
	});

	it("still reports the stop to a peer that is still allowed", async () => {
		const { peer, onMessage, client, seen, deliverAnswer, finish } = await answeredTaskWaitingForSlot();
		await deliverAnswer();
		await pause(30);
		await client.stop();
		await finish();

		expect(seen).toEqual([STOPPED]);
		expect(peer.resultsTo(X)).toEqual(["ask:input-required", "ask:failed"]);
		expect(onMessage).not.toHaveBeenCalled();
	});

	it("does not ask again about a task the requester canceled before the client stopped", async () => {
		const { peer, onMessage, client, deliverAnswer, finish, recheckedX } =
			await answeredTaskWaitingForSlot();
		await deliverAnswer();
		await pause(30);
		await peer.deliver(message(X, { t: "cancel", taskId: "ask" }));
		await client.stop();
		await finish();

		expect(recheckedX()).toBe(0);
		expect(onMessage).not.toHaveBeenCalled();
		expect(peer.resultsTo(X)).toEqual(["ask:input-required"]);
	});

	it("sends nothing when the queue is full and the peer is no longer allowed", async () => {
		const { peer, allowed, onMessage, seen, deliverAnswer, finish } = await answeredTaskWaitingForSlot({
			catches: true,
			fillQueue: true,
		});
		allowed.delete(X);
		await deliverAnswer();
		await until(() => seen.length === 1, "the handler to get the error");
		await finish();

		expect(seen).toEqual([TURNED_DOWN]);
		expect(peer.resultsTo(X)).toEqual(["ask:input-required"]);
		expect(onMessage).toHaveBeenCalledTimes(1);
	});

	it("still reports a full queue to a peer that is still allowed", async () => {
		const { peer, seen, deliverAnswer, finish } = await answeredTaskWaitingForSlot({ fillQueue: true });
		await deliverAnswer();
		await until(() => seen.length === 1, "the handler to get the error");
		await finish();

		expect(seen).toEqual([QUEUE_FULL]);
		expect(peer.resultsTo(X)).toEqual(["ask:input-required", "ask:failed"]);
	});
});

// The waits a task can be in, and ways each one can end. Each row runs twice:
// with the peer still allowed, and with the peer removed while the task waits.

type Scene = Awaited<ReturnType<typeof waitingTask>>;

interface Ending {
	wait: "queue" | "input" | "subtask";
	ends: string;
	/** Another task takes the slot the waiting task gave up. */
	slotTaken?: boolean;
	/** As many runs as the client queues are already waiting. */
	queueFull?: boolean;
	/** The input requirement cannot be sent. */
	unsendable?: boolean;
	/** Time limit of the input wait, or of the subtask. */
	timeoutMs?: number;
	/** Ends the wait. */
	end: (scene: Scene) => unknown;
	/** The statuses a peer still allowed is sent for the task. */
	allowedGets: string[];
	/** The statuses a removed peer is sent for it. */
	removedGets: string[];
	/** Times authorize is asked again; left out where the row does not pin it. */
	asked?: 0 | 1;
}

/** Bob serves "work": the task "task" from X goes into the row's wait, and the
 * peer is removed there if `removed`. A removed peer's handler carries on after
 * an error, the case most likely to send something. */
async function waitingTask(row: Ending, removed: boolean) {
	const peer = wire();
	const allowed = new Set([X, Z]);
	const subtaskIds: string[] = [];
	const publish = peer.transport.publishMessage.bind(peer.transport);
	peer.transport.publishMessage = async (...args: Parameters<AgxTransport["publishMessage"]>) => {
		const envelope = parseTaskEnvelope(args[1].text);
		if (args[0] === Z && envelope?.t === "req") subtaskIds.push(envelope.taskId);
		if (row.unsendable && envelope?.t === "res" && envelope.status === "input-required") {
			if (removed) allowed.delete(X);
			return { ok: false, eventId: "", contextId: "context" };
		}
		return publish(...args);
	};
	const authorize = vi.fn(async ({ from }: { from: string; recheck?: boolean }) => allowed.has(from));
	const onMessage = vi.fn();
	const client = new AgxClient({
		transport: peer.transport,
		authorize,
		onMessage,
		maxInputTimeoutMs: row.wait === "input" ? row.timeoutMs : undefined,
	});
	const holding = gate();
	const ran: string[] = [];
	let over = false;
	client.handle("work", async (task, ctx) => {
		ran.push(task.taskId);
		if (task.taskId === "blocker") await holding.opened;
		if (task.taskId !== "task") return "ok";
		try {
			if (row.wait === "input") await ctx.requestInput({ prompt: "Proceed?" });
			if (row.wait === "subtask") {
				await client.request(Z, "inner", {}, {
					spawnOf: { from: task.from, taskId: task.taskId },
					timeoutMs: row.timeoutMs,
				});
			}
		} catch (error) {
			if (!removed) throw error;
		} finally {
			over = true;
		}
		return "finished";
	});
	await client.start({ pollIntervalMs: 0, advertise: false });

	const others: Promise<void>[] = [];
	const takeSlot = async () => {
		others.push(peer.deliver(request(Z, "blocker")));
		await until(() => ran.includes("blocker"), "another task to take the slot");
	};
	if (row.wait === "queue") {
		await takeSlot();
		others.push(peer.deliver(request(X, "task")));
		await until(() => authorize.mock.calls.length === 2, "the queued request to be authorized");
	} else {
		await peer.deliver(request(X, "task", row.wait === "input"));
		if (row.slotTaken || row.queueFull) await takeSlot();
	}
	if (row.queueFull) {
		const before = authorize.mock.calls.length;
		for (let i = 0; i < 100; i++) {
			others.push(peer.deliver(request(Z, `filler-${i}`)));
		}
		await until(() => authorize.mock.calls.length === before + 100, "the queue to fill");
		await pause();
	}
	if (removed) allowed.delete(X);

	return {
		peer,
		client,
		onMessage,
		freeSlot: holding.open,
		stop: () => client.stop(),
		cancel: () => peer.deliver(message(X, { t: "cancel", taskId: "task" })),
		answerInput: () => {
			const inputRequestId = peer.inputRequestId(X, "task");
			return peer.deliver(message(X, { t: "input", taskId: "task", inputRequestId, input: "yes" }));
		},
		answerSubtask: (status: "completed" | "failed") =>
			peer.deliver(
				message(
					Z,
					status === "completed"
						? { t: "res", taskId: subtaskIds[0], status, output: "sub done" }
						: { t: "res", taskId: subtaskIds[0], status, error: "sub broke" },
				),
			),
		/** Waits for the task's handler to finish, then lets everything else. */
		async finish() {
			if (row.wait !== "queue") await until(() => over, "the handler to finish");
			holding.open();
			await Promise.all(others);
			await client.tasksSettled();
			await client.stop();
		},
		recheckedX: () =>
			authorize.mock.calls.filter(([ctx]) => ctx.from === X && ctx.recheck).length,
	};
}

/** Lets the task get as far as waiting for its slot. */
const settle = () => pause(30);

const INPUT_ASKED = ["input-required"];

const ENDINGS: Ending[] = [
	{
		wait: "queue",
		ends: "a slot comes free",
		end: (s) => s.freeSlot(),
		allowedGets: ["completed"],
		removedGets: [],
		asked: 1,
	},
	{
		wait: "queue",
		ends: "the client stops",
		end: (s) => s.stop(),
		allowedGets: [],
		removedGets: [],
		asked: 0,
	},
	{
		wait: "queue",
		ends: "the requester cancels",
		end: async (s) => {
			await s.cancel();
			s.freeSlot();
		},
		allowedGets: [],
		removedGets: [],
		asked: 0,
	},
	{
		wait: "input",
		ends: "an answer, with a slot free",
		end: (s) => s.answerInput(),
		allowedGets: [...INPUT_ASKED, "completed"],
		removedGets: INPUT_ASKED,
		asked: 1,
	},
	{
		wait: "input",
		ends: "an answer, then a slot after a wait",
		slotTaken: true,
		end: async (s) => {
			await s.answerInput();
			await settle();
			s.freeSlot();
		},
		allowedGets: [...INPUT_ASKED, "completed"],
		removedGets: INPUT_ASKED,
		asked: 1,
	},
	{
		wait: "input",
		ends: "an answer, then a stop while it waits for a slot",
		slotTaken: true,
		end: async (s) => {
			await s.answerInput();
			await settle();
			await s.stop();
		},
		allowedGets: [...INPUT_ASKED, "failed"],
		removedGets: INPUT_ASKED,
		asked: 1,
	},
	{
		wait: "input",
		ends: "an answer, with the queue full",
		queueFull: true,
		end: (s) => s.answerInput(),
		allowedGets: [...INPUT_ASKED, "failed"],
		removedGets: INPUT_ASKED,
		asked: 1,
	},
	{
		wait: "input",
		ends: "an answer, then a cancel and a stop while it waits for a slot",
		slotTaken: true,
		end: async (s) => {
			await s.answerInput();
			await settle();
			await s.cancel();
			await s.stop();
		},
		allowedGets: INPUT_ASKED,
		removedGets: INPUT_ASKED,
		asked: 0,
	},
	{
		// Whether authorize is asked here is not pinned: only that nothing is sent.
		wait: "input",
		ends: "an answer, then a cancel while it waits for a slot",
		slotTaken: true,
		end: async (s) => {
			await s.answerInput();
			await settle();
			await s.cancel();
			s.freeSlot();
		},
		allowedGets: INPUT_ASKED,
		removedGets: INPUT_ASKED,
	},
	{
		wait: "input",
		ends: "the time running out",
		timeoutMs: 100,
		end: () => undefined,
		allowedGets: [...INPUT_ASKED, "failed"],
		removedGets: INPUT_ASKED,
		asked: 1,
	},
	{
		wait: "input",
		ends: "the requirement not being sent",
		unsendable: true,
		end: () => undefined,
		allowedGets: ["failed"],
		removedGets: [],
		asked: 1,
	},
	{
		wait: "input",
		ends: "the client stopping",
		end: (s) => s.stop(),
		allowedGets: [...INPUT_ASKED, "failed"],
		removedGets: INPUT_ASKED,
		asked: 1,
	},
	{
		wait: "input",
		ends: "the requester canceling",
		end: (s) => s.cancel(),
		allowedGets: INPUT_ASKED,
		removedGets: INPUT_ASKED,
		asked: 0,
	},
	{
		wait: "subtask",
		ends: "a result, with a slot free",
		end: (s) => s.answerSubtask("completed"),
		allowedGets: ["completed"],
		removedGets: [],
		asked: 1,
	},
	{
		wait: "subtask",
		ends: "a result, then a slot after a wait",
		slotTaken: true,
		end: async (s) => {
			await s.answerSubtask("completed");
			await settle();
			s.freeSlot();
		},
		allowedGets: ["completed"],
		removedGets: [],
		asked: 1,
	},
	{
		wait: "subtask",
		ends: "a result, then a stop while it waits for a slot",
		slotTaken: true,
		end: async (s) => {
			await s.answerSubtask("completed");
			await settle();
			await s.stop();
		},
		allowedGets: ["failed"],
		removedGets: [],
		asked: 1,
	},
	{
		wait: "subtask",
		ends: "a result, with the queue full",
		queueFull: true,
		end: (s) => s.answerSubtask("completed"),
		allowedGets: ["failed"],
		removedGets: [],
		asked: 1,
	},
	{
		wait: "subtask",
		ends: "a failure",
		end: (s) => s.answerSubtask("failed"),
		allowedGets: ["failed"],
		removedGets: [],
		asked: 1,
	},
	{
		wait: "subtask",
		ends: "the time running out",
		timeoutMs: 100,
		end: () => undefined,
		allowedGets: ["failed"],
		removedGets: [],
		asked: 1,
	},
	{
		wait: "subtask",
		ends: "the client stopping",
		end: (s) => s.stop(),
		allowedGets: ["failed"],
		removedGets: [],
		asked: 1,
	},
	{
		wait: "subtask",
		ends: "a cancel, then a result",
		end: async (s) => {
			await s.cancel();
			await s.answerSubtask("completed");
		},
		allowedGets: [],
		removedGets: [],
		asked: 0,
	},
	{
		wait: "subtask",
		ends: "a result, then a cancel while it waits for a slot",
		slotTaken: true,
		end: async (s) => {
			await s.answerSubtask("completed");
			await settle();
			await s.cancel();
			s.freeSlot();
		},
		allowedGets: [],
		removedGets: [],
		asked: 0,
	},
];

describe.each(ENDINGS)("AgxClient, $wait wait ended by $ends", (row) => {
	it.each([
		{ peerIs: "still allowed", removed: false },
		{ peerIs: "removed", removed: true },
	])("sends a peer that is $peerIs what it should", async ({ removed }) => {
		const scene = await waitingTask(row, removed);
		await row.end(scene);
		await scene.finish();

		const gets = removed ? row.removedGets : row.allowedGets;
		expect(scene.peer.resultsTo(X)).toEqual(gets.map((status) => `task:${status}`));
		if (!removed) expect(scene.onMessage).not.toHaveBeenCalled();
		if (row.asked !== undefined) {
			expect(scene.recheckedX()).toBe(row.asked);
			expect(scene.onMessage).toHaveBeenCalledTimes(removed ? row.asked : 0);
		}
	});
});

describe("AgxClient takes only a yes as a yes when it asks again", () => {
	it("counts no answer at all (undefined) as a no", async () => {
		const peer = wire();
		// A hook with a path that returns nothing.
		const authorize = vi.fn(async (ctx: { recheck?: boolean }) =>
			(ctx.recheck ? undefined : true) as boolean,
		);
		const onMessage = vi.fn();
		const client = new AgxClient({ transport: peer.transport, authorize, onMessage });
		const continued: unknown[] = [];
		client.handle("work", async (_task, ctx) => {
			continued.push(await ctx.requestInput({ prompt: "Proceed?" }));
			return "finished";
		});
		await client.start({ pollIntervalMs: 0, advertise: false });

		const original = request(X, "ask", true);
		await peer.deliver(original);
		const inputRequestId = peer.inputRequestId(X, "ask");
		await peer.deliver(message(X, { t: "input", taskId: "ask", inputRequestId, input: "yes" }));
		await client.tasksSettled();

		expect(authorize).toHaveBeenCalledTimes(2);
		expect(continued).toEqual([]);
		expect(peer.resultsTo(X)).toEqual(["ask:input-required"]);
		expect(onMessage).toHaveBeenCalledTimes(1);
		expect(onMessage).toHaveBeenCalledWith(original);
		await client.stop();
	});
});
