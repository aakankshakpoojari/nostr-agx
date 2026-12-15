import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	ActivityHub,
	ConsoleActivitySink,
	JsonlActivitySink,
	createActivityContext,
	activityJournalPath,
	type ActivityEvent,
	type ActivitySink,
} from "./activity.js";

function sinkCollector() {
	const events: ActivityEvent[] = [];
	const directed: { event: ActivityEvent; to: string }[] = [];
	const sink: ActivitySink = {
		emit: async (event) => {
			events.push(event);
		},
		emitDirected: async (event, to) => {
			directed.push({ event, to });
			events.push(event);
		},
	};
	return { sink, events, directed };
}

describe("ActivityHub", () => {
	it("fans an emission out to every sink", async () => {
		const a = sinkCollector();
		const b = sinkCollector();
		const hub = new ActivityHub([a.sink, b.sink]);
		await hub.emit({ level: "info", text: "halfway", taskId: "t-1" });
		expect(a.events).toHaveLength(1);
		expect(b.events).toHaveLength(1);
		expect(a.events[0]?.text).toBe("halfway");
	});

	it("routes ctx.notify through emitDirected with the addressee", async () => {
		const a = sinkCollector();
		const hub = new ActivityHub([a.sink]);
		const ctx = createActivityContext({ hub, task: { taskId: "t-1", from: "a".repeat(64) } });
		await ctx.notify("b".repeat(64), "over to you");
		expect(a.directed).toEqual([
			{ event: expect.objectContaining({ text: "over to you", taskId: "t-1" }), to: "b".repeat(64) },
		]);
	});

	it("a failing sink never fails the emission or its peers", async () => {
		const good = sinkCollector();
		const bad: ActivitySink = { emit: async () => { throw new Error("disk full"); } };
		const hub = new ActivityHub([bad, good.sink]);
		await expect(
			createActivityContext({ hub, task: { taskId: "t-1", from: "a".repeat(64) } }).log("ok"),
		).resolves.toBeUndefined();
		expect(good.events).toHaveLength(1);
	});

	it("spawn without a peer or dispatcher fails with a clear error", async () => {
		const hub = new ActivityHub([]);
		const ctx = createActivityContext({ hub, task: { taskId: "t-1", from: "a".repeat(64) } });
		await expect(ctx.spawn("invoice.audit", {})).rejects.toThrow(/peer/);
		const dispatcher = vi.fn(async () => ({ ok: true }));
		hub.setDispatcher(dispatcher);
		await expect(ctx.spawn("invoice.audit", { ref: "x" }, { peer: "p" })).resolves.toEqual({ ok: true });
		// A task-context spawn names the task it parks: the client releases that
		// task's concurrency slot for the wait.
		expect(dispatcher).toHaveBeenCalledWith(
			"invoice.audit",
			{ ref: "x" },
			{ peer: "p" },
			{ from: "a".repeat(64), taskId: "t-1" },
		);
	});

	it("dispatch resolves a peerless spawn through the capability resolver", async () => {
		const hub = new ActivityHub([]);
		const dispatcher = vi.fn(async () => "result");
		hub.setDispatcher(dispatcher);
		hub.setDispatchResolver(async (capability) => (capability === "invoice.audit" ? "f".repeat(64) : null));
		await expect(hub.dispatch("invoice.audit", {})).resolves.toBe("result");
		expect(dispatcher).toHaveBeenCalledWith("invoice.audit", {}, { peer: "f".repeat(64) }, undefined);
	});

	it("a spawn made inside a task tells the dispatcher which task it parks", async () => {
		const hub = new ActivityHub([]);
		const dispatcher = vi.fn(async () => "result");
		hub.setDispatcher(dispatcher);
		const ctx = createActivityContext({ hub, task: { taskId: "t-1", from: "a".repeat(64) } });
		await expect(ctx.spawn("invoice.audit", { ref: "x" }, { peer: "p" })).resolves.toBe("result");
		expect(dispatcher).toHaveBeenCalledWith(
			"invoice.audit",
			{ ref: "x" },
			{ peer: "p" },
			{ from: "a".repeat(64), taskId: "t-1" },
		);
	});

	it("`existing` without a candidate is an error; `auto` falls back to the provider", async () => {
		const hub = new ActivityHub([]);
		const dispatcher = vi.fn(async () => "made");
		const stop = vi.fn(async () => undefined);
		hub.setDispatcher(dispatcher);
		hub.setDispatchResolver(async () => null);
		await expect(
			hub.dispatch("invoice.audit", {}, { mode: "existing" }),
		).rejects.toThrow(/no allowlisted agent/);

		hub.setSpawnProvider({
			start: async (spec) => {
				expect(spec.capability).toBe("invoice.audit");
				return { npub: "npub1spawned", stop };
			},
		});
		// auto: nothing existing → created on demand, task runs, teardown runs.
		await expect(hub.dispatch("invoice.audit", {})).resolves.toBe("made");
		expect(dispatcher).toHaveBeenLastCalledWith("invoice.audit", {}, { peer: "npub1spawned" }, undefined);
		expect(stop).toHaveBeenCalled();
	});

	it("an `auto` spawn that creates an agent still tells the dispatcher which task it parks", async () => {
		const hub = new ActivityHub([]);
		const dispatcher = vi.fn(async () => "made");
		const stop = vi.fn(async () => undefined);
		hub.setDispatcher(dispatcher);
		hub.setDispatchResolver(async () => null);
		hub.setSpawnProvider({ start: async () => ({ npub: "npub1spawned", stop }) });
		const ctx = createActivityContext({ hub, task: { taskId: "t-1", from: "a".repeat(64) } });
		await expect(ctx.spawn("invoice.audit", {})).resolves.toBe("made");
		expect(dispatcher).toHaveBeenCalledWith(
			"invoice.audit",
			{},
			{ peer: "npub1spawned" },
			{ from: "a".repeat(64), taskId: "t-1" },
		);
		expect(stop).toHaveBeenCalled();
	});

	it("`new` without a provider says so — it never silently falls back", async () => {
		const hub = new ActivityHub([]);
		hub.setDispatchResolver(async () => "e".repeat(64)); // an existing agent COULD serve
		hub.setDispatcher(async () => "x");
		await expect(hub.dispatch("invoice.audit", {}, { mode: "new" })).rejects.toThrow(/SpawnProvider/);
	});

	it("a spawned agent is stopped even when its task throws", async () => {
		const hub = new ActivityHub([]);
		hub.setDispatcher(async () => {
			throw new Error("handler failed");
		});
		const stop = vi.fn(async () => undefined);
		hub.setSpawnProvider({ start: async () => ({ npub: "npub1x", stop }) });
		await expect(hub.dispatch("invoice.audit", {}, { mode: "new" })).rejects.toThrow("handler failed");
		expect(stop).toHaveBeenCalled();
	});

	it("the dispatch pipeline itself is activity: resolving, picked, released", async () => {
		const collector = sinkCollector();
		const hub = new ActivityHub([collector.sink]);
		let calls = 0;
		const dispatcher = vi.fn(async () => {
			calls += 1;
			if (calls > 1) throw new Error("handler failed"); // the second subtask fails
			return "ok";
		});
		hub.setDispatcher(dispatcher);
		hub.setDispatchResolver(async (capability) => (capability === "invoice.audit" ? "f".repeat(64) : null));
		const ctx = createActivityContext({ hub, task: { taskId: "t-1", from: "a".repeat(64) } });

		await ctx.spawn("invoice.audit", {});
		const texts = collector.events.map((e) => e.text);
		expect(texts.some((t) => t.includes('looking for an agent serving "invoice.audit"'))).toBe(true);
		expect(texts.some((t) => t.includes("dispatch: invoice.audit →"))).toBe(true);

		// A failed subtask is announced AND the resolver lines still flow.
		await expect(ctx.spawn("invoice.audit", {})).rejects.toThrow("handler failed");
		expect(
			collector.events.map((e) => e.text).some((t) => t.includes("subtask on") && t.includes("failed")),
		).toBe(true);
	});

	it("on-demand spawning is announced: created on demand, created, released", async () => {
		const collector = sinkCollector();
		const hub = new ActivityHub([collector.sink]);
		hub.setDispatcher(async () => "made");
		hub.setSpawnProvider({
			start: async () => ({ npub: "npub1spawned0000", stop: async () => undefined }),
		});
		const ctx = createActivityContext({ hub, task: { taskId: "t-1", from: "a".repeat(64) } });
		await ctx.spawn("invoice.audit", {});
		const texts = collector.events.map((e) => e.text);
		expect(texts.some((t) => t.includes("creating an agent for"))).toBe(true);
		expect(texts.some((t) => t.includes("created for"))).toBe(true);
		expect(texts[texts.length - 1]).toContain("released");
	});
});

describe("sinks", () => {
	it("the console sink renders a progress line with its percent", async () => {
		const lines: string[] = [];
		const sink = new ConsoleActivitySink((line) => lines.push(line));
		await sink.emit({ level: "progress", percent: 40, text: "line items checked" });
		await sink.emit({ level: "info", text: "reading the payload" });
		expect(lines).toEqual(["40% line items checked", "reading the payload"]);
	});

	it("the jsonl sink appends one JSON line per emission", async () => {
		const dir = mkdtempSync(join(tmpdir(), "agx-activity-"));
		const path = activityJournalPath(dir);
		const sink = new JsonlActivitySink(path);
		await sink.emit({ level: "info", text: "started", taskId: "t-1" });
		const lines = readFileSync(path, "utf8").trim().split("\n");
		expect(lines).toHaveLength(1);
		expect(JSON.parse(lines[0])).toMatchObject({ level: "info", text: "started", taskId: "t-1" });
	});
});
