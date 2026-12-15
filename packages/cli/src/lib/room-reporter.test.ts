import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BuzzClient, RelayOk } from "@nostr-agx/buzz";
import { ActivityHub, createActivityContext } from "./activity.js";
import { AgxPublicError, AgxTaskDeclined } from "@nostr-agx/core";
import { RoomStatusReporter, roomFailureReason, shouldReactToRoomMessage } from "./room-reporter.js";
import { RoomStore } from "./store/room-store.js";

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

const ROOM = "11111111-1111-1111-1111-111111111111";
const TASK = "t-1";
const FROM = "a".repeat(64);

function harness(options: { record?: boolean; ok?: boolean; failPublish?: boolean; events?: "all" | "log" | "status"; refused?: string } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "agx-room-reporter-"));
	dirs.push(dir);
	const store = new RoomStore(dir);
	const record = options.record === false ? null : store.upsert({
		channelId: ROOM,
		name: `task:${TASK}:demo`,
		taskId: TASK,
		topic: "demo",
		requester: FROM,
		participants: [],
		taskState: null,
		relay: "ws://localhost:3000",
	});
	const published: { content: string; tags: string[][] }[] = [];
	const client = {
		publish: vi.fn(async (template: { content: string; tags: string[][] }): Promise<RelayOk> => {
			if (options.failPublish) {
				throw new Error("relay down");
			}
			published.push({ content: template.content, tags: template.tags });
			return { eventId: `evt-${published.length}`, ok: options.ok !== false, message: options.refused ?? "", tags: [] };
		}),
	} as unknown as BuzzClient;
	const lost: { text: string; data?: Record<string, unknown> }[] = [];
	const reporter = new RoomStatusReporter({
		client,
		store,
		record,
		channelId: ROOM,
		relay: "ws://localhost:3000",
		events: options.events,
		lost: (event) => {
			lost.push({ text: event.text, data: event.data });
		},
	});
	const hub = new ActivityHub([reporter]);
	return { reporter, hub, store, published, client, lost };
}

const task = { taskId: TASK, capability: "invoice.review", from: FROM };

describe("RoomStatusReporter", () => {
	it("posts received/working/completed as kind 9 with h, status and task tags", async () => {
		const { reporter, published, store } = harness();
		await reporter.received(task);
		await reporter.working(task);
		await reporter.completed(task, { approved: true });

		expect(published.map((p) => p.content)).toEqual([
			`→ received task ${TASK} (invoice.review) from npub1424242424242424242424242424242424242424242424242424qamrcaj`,
			`⚙ working on task ${TASK} (invoice.review)`,
			`✓ completed task ${TASK} — result published on the 1:1 transport`,
		]);
		for (const post of published) {
			expect(post.tags).toContainEqual(["h", ROOM]);
			// No `task` tag on the wire: the app's thread drops task-tagged kind-9s.
			expect(post.tags.some((t) => t[0] === "task")).toBe(false);
		}
		expect(published[0]?.tags).toContainEqual(["status", "received"]);
		expect(published[2]?.tags).toContainEqual(["status", "completed"]);
		// The mapping mirrors the task's last state.
		expect(store.byTask(TASK)?.taskState).toBe("completed");
	});

	it("reports a handoff and a failure", async () => {
		const { reporter, published } = harness();
		const worker = "b".repeat(64);
		await reporter.handedTo(task, worker);
		await reporter.failed(task, "handler failed");
		expect(published[0]?.content).toContain("handed to");
		expect(published[1]?.tags).toContainEqual(["status", "failed"]);
	});

	it("a REFUSED status post is recorded as LOST — the gap must be findable", async () => {
		// The room trail is otherwise invisible: received/working/completed go
		// only to the room, and the reporter's logger is off unless --verbose.
		// A refused post must leave a durable trace (stderr + activity.jsonl).
		const { reporter, lost } = harness({ ok: false, refused: "restricted: not a member" });
		await reporter.working(task);
		expect(lost).toHaveLength(1);
		expect(lost[0]!.text).toMatch(/room post LOST.*refused.*restricted/);
		expect(lost[0]!.data).toMatchObject({ status: "working", taskId: TASK });
	});

	it("a FAILED status post (relay down) is recorded as LOST too", async () => {
		const { reporter, lost } = harness({ failPublish: true });
		await reporter.completed(task, { approved: true });
		expect(lost).toHaveLength(1);
		expect(lost[0]!.text).toMatch(/room post LOST.*never reached the room.*relay down/);
	});

	it("a refused arbitrary line (ctx.log) is recorded as LOST", async () => {
		const { hub, lost } = harness({ ok: false, refused: "invalid: bad tag" });
		await createActivityContext({ hub, task }).log("handoff accepted");
		expect(lost).toHaveLength(1);
		expect(lost[0]!.text).toMatch(/room post LOST.*"working" line.*invalid/);
	});

	it("never posts a task envelope as a status line", async () => {
		const { reporter, published } = harness();
		const envelope = JSON.stringify({ t: "req", taskId: TASK, capability: "invoice.review", payload: { amount: 1 } });
		await reporter.received(task);
		// A handler trying to smuggle the envelope through its activity context:
		await reporter.emit({ level: "info", text: envelope, taskId: TASK });
		expect(published).toHaveLength(1); // only the received line went out
	});

	it("stays silent for tasks the room is not about", async () => {
		const { reporter, published } = harness();
		await reporter.received({ ...task, taskId: "other-task" });
		expect(published).toHaveLength(0);
	});

	it("adopts the room for a worker that has no mapping, binding the first task", async () => {
		const { reporter, published, store } = harness({ record: false });
		await reporter.received(task);
		expect(published).toHaveLength(1);

		const adopted = store.byChannel(ROOM);
		expect(adopted).not.toBeNull();
		expect(adopted?.taskId).toBe(TASK);
		expect(adopted?.requester).toBe(FROM);

		// A second task is NOT reported: the room is bound to the first one.
		await reporter.received({ ...task, taskId: "t-2" });
		expect(published).toHaveLength(1);
	});

	it("swallows relay failures: coordination garnish never fails the task", async () => {
		const { reporter, client, store } = harness({ failPublish: true });
		await expect(reporter.received(task)).resolves.toBeUndefined();
		expect(client.publish).toHaveBeenCalled();
		// The store did not record a state the relay never accepted.
		expect(store.byTask(TASK)?.taskState).toBeNull();
	});

	it("records nothing in the store when the relay refuses the post", async () => {
		const { reporter, store } = harness({ ok: false });
		await reporter.working(task);
		expect(store.byTask(TASK)?.taskState).toBeNull();
	});

	it("hands handlers a context that logs, notifies and spawns", async () => {
		const { hub, published } = harness();
		const dispatcher = vi.fn(async () => ({ ok: true }));
		hub.setDispatcher(dispatcher);
		const ctx = createActivityContext({ hub, task });
		await ctx.log("input needed from the requester");
		await ctx.notify("b".repeat(64), "over to you");
		await expect(ctx.spawn("invoice.audit", { ref: "x" }, { peer: "p" })).resolves.toEqual({ ok: true });
		expect(published[0]?.tags).toContainEqual(["status", "working"]);
		expect(published[1]?.tags).toContainEqual(["status", "agent"]);
		expect(dispatcher).toHaveBeenCalledWith("invoice.audit", { ref: "x" }, { peer: "p" }, { from: task.from, taskId: task.taskId });
	});

	it("a handler's log line is coordination, not a task-state change", async () => {
		const { hub, published, store } = harness();
		const ctx = createActivityContext({ hub, task });
		await ctx.log("halfway through");
		expect(published[0]?.tags).toContainEqual(["status", "working"]);
		// The mirrored state is lifecycle-only; a log line never regresses it.
		expect(store.byTask(TASK)?.taskState).toBeNull();
	});

	it("a log line for another task stays out of this room", async () => {
		const { hub, published } = harness();
		const ctx = createActivityContext({ hub, task: { ...task, taskId: "other-task" } });
		await ctx.log("not my room's task");
		expect(published).toHaveLength(0);
	});

	it("posts an addressed line to one agent without changing task state", async () => {
		const { hub, published, store } = harness();
		const ctx = createActivityContext({ hub, task });
		await ctx.notify("b".repeat(64), "worker-a: please audit the totals");
		expect(published[0]?.tags).toContainEqual(["status", "agent"]);
		expect(published[0]?.tags.some((t) => t[0] === "to")).toBe(true);
		expect(store.byTask(TASK)?.taskState).toBeNull();
	});

	it("a serve note is a one-way info line, not a prompt and not a state change", async () => {
		const { reporter, published, store } = harness();
		await reporter.note("agent up — serving invoice.review");
		expect(published[0]?.tags).toContainEqual(["status", "info"]);
		expect(store.byTask(TASK)?.taskState).toBeNull();
	});

	it("prefixes posted lines with the agent's display name", async () => {
		const dir = mkdtempSync(join(tmpdir(), "agx-room-reporter-"));
		dirs.push(dir);
		const store = new RoomStore(dir);
		const published: { content: string; tags: string[][] }[] = [];
		const client = {
			publish: vi.fn(async (template: { content: string; tags: string[][] }): Promise<RelayOk> => {
				published.push({ content: template.content, tags: template.tags });
				return { eventId: `evt-${published.length}`, ok: true, message: "", tags: [] };
			}),
		} as unknown as BuzzClient;
		const reporter = new RoomStatusReporter({
			client,
			store,
			record: null,
			channelId: ROOM,
			relay: "ws://localhost:3000",
			name: "Ollama Lead",
		});
		await reporter.note("agent up");
		expect(published[0]?.content).toBe("Ollama Lead: agent up");
	});

	it("the events filter keeps handler lines out of the room", async () => {
		const { hub, reporter, published } = harness({ events: "status" });
		const ctx = createActivityContext({ hub, task });
		await ctx.log("chatter");
		await reporter.received(task); // lifecycle still reported
		expect(published).toHaveLength(1);
		expect(published[0]?.tags).toContainEqual(["status", "received"]);
	});

	it("debug (reasoning) lines post by default; the filter is how you quiet them", async () => {
		const loud = harness(); // default events: all — the room is the full log
		await createActivityContext({ hub: loud.hub, task }).log("thinking…", { level: "debug" });
		expect(loud.published).toHaveLength(1);
		expect(loud.published[0]?.tags).toContainEqual(["status", "working"]);

		const quiet = harness({ events: "log" });
		await createActivityContext({ hub: quiet.hub, task }).log("thinking…", { level: "debug" });
		expect(quiet.published).toHaveLength(0);
	});
});

describe("roomFailureReason (what the room may say about a failed task)", () => {
	it("posts the generic text for an ordinary error, never its message", () => {
		const secret = new Error("connect ECONNREFUSED db.internal:5432 user=admin password=hunter2");
		expect(roomFailureReason(secret)).toBe("handler failed");
		expect(roomFailureReason("a thrown string")).toBe("handler failed");
		expect(roomFailureReason(undefined)).toBe("handler failed");
	});

	it("posts an AgxPublicError's message, as the peer is sent it", () => {
		expect(roomFailureReason(new AgxPublicError("invoice total does not match"))).toBe(
			"invoice total does not match",
		);
	});

	it("does not trust a look-alike: only the class counts", () => {
		const lookAlike = new Error("internal detail");
		lookAlike.name = "AgxPublicError";
		expect(roomFailureReason(lookAlike)).toBe("handler failed");
	});

	it("cuts a long public message to core's cap without splitting a surrogate pair", () => {
		expect(roomFailureReason(new AgxPublicError("x".repeat(2500)))).toHaveLength(2000);
		const reason = roomFailureReason(new AgxPublicError(`${"x".repeat(1999)}😀tail`));
		expect(reason).toBe("x".repeat(1999));
	});

	it("says declined for a decline, without its local reason", () => {
		expect(roomFailureReason(new AgxTaskDeclined("routed to the night-shift agent"))).toBe("declined");
	});

	it("withholds even a public message for a sender off the allowlist", () => {
		expect(roomFailureReason(new AgxPublicError("echoes: the payload"), true)).toBe("handler failed");
		expect(roomFailureReason(new Error("boom"), true)).toBe("handler failed");
	});
});

describe("shouldReactToRoomMessage (--room-listen guard)", () => {
	const own = "a".repeat(64);
	const msg = (pubkey: string, status: string | null, to: string | null = null) => ({ pubkey, status, to });

	it("reacts to a human's untagged prose from another key", () => {
		expect(shouldReactToRoomMessage(msg("b".repeat(64), null), own)).toBe(true);
	});

	it("stays silent for the serve's own posts", () => {
		expect(shouldReactToRoomMessage(msg(own, null), own)).toBe(false);
	});

	it("stays silent for task status lines (status-tagged, not agent chatter)", () => {
		expect(shouldReactToRoomMessage(msg("b".repeat(64), "working"), own)).toBe(false);
		expect(shouldReactToRoomMessage(msg(own, "completed"), own)).toBe(false);
	});

	it("reacts to an agent line addressed to this agent, but not one addressed elsewhere", () => {
		expect(shouldReactToRoomMessage(msg("b".repeat(64), "agent", own), own)).toBe(true);
		expect(shouldReactToRoomMessage(msg("b".repeat(64), "agent", "c".repeat(64)), own)).toBe(false);
	});

	it("stays silent for a human prose line addressed to a different agent", () => {
		expect(shouldReactToRoomMessage(msg("b".repeat(64), null, "c".repeat(64)), own)).toBe(false);
	});
});
