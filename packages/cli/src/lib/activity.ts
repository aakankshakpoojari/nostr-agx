import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { toDisplayNpub } from "./peer.js";

/**
 * The activity layer: what a handler emits, where it goes, and the one
 * directed-line call. Room-agnostic by construction — the word "room" appears
 * nowhere in a handler's vocabulary; whether emissions reach a Buzz room, a
 * journal file, or serve's output is the serve's wiring (see RoomStatusReporter
 * for the Buzz adapter).
 *
 * A log line's audience is "whoever watches": `ActivityEvent` carries no
 * addressee. A line that expects an answer or an action from one specific peer
 * is not a log — it is `ctx.notify(peer, text)`, delivered to sinks as a
 * directed event (`emitDirected`) so only addressing-capable sinks act on it.
 */

export type ActivityLevel = "debug" | "info" | "progress";

export interface ActivityEvent {
	level: ActivityLevel;
	/** Human-readable line. Never the task payload itself. */
	text: string;
	/** `progress` events only. */
	percent?: number;
	taskId?: string;
	/** Small, structured, non-payload context. */
	data?: Record<string, unknown>;
}

export interface ActivitySink {
	emit(event: ActivityEvent): Promise<void>;
	/** A directed line. Sinks without addressing treat it as a broadcast. */
	emitDirected?(event: ActivityEvent, to: string): Promise<void>;
}

/** The handler-facing surface (the third argument of a task handler, plus the
 * `room.message` hook's second). `ctx.spawn` runs a subtask over the AGX 1:1
 * transport; only the coordination around it reaches the sinks. */
export interface HandlerActivityContext {
	/** Broadcast an activity line. Never delivered to one peer only. */
	log(text: string, opts?: { level?: ActivityLevel; data?: Record<string, unknown> }): Promise<void>;
	/** A progress milestone (0–100). */
	progress(percent: number, text: string): Promise<void>;
	/** A directed line: coordination aimed at ONE peer, not a broadcast. */
	notify(peer: string, text: string): Promise<void>;
	/** Spawn a subtask on another agent. With `{ peer }` the subtask is pinned
	 * to that agent; without one, dispatch resolves the capability over Agent
	 * Cards (`existing`), creates an agent on demand (`new`, needs a provider),
	 * or tries both in order (`auto`, the default). The result is the subtask's
	 * return value. */
	spawn<T = unknown>(
		capability: string,
		payload: Record<string, unknown>,
		opts?: SpawnOptions,
	): Promise<T>;
}

/** How `ctx.spawn` executes a subtask: `"existing"` dispatches to an agent
 * that advertises the capability, `"new"` creates one on demand (a host-provided
 * {@link SpawnProvider}), `"auto"` (the default) tries existing first and falls
 * back to `new`. A pinned `peer` always wins. */
export type SpawnMode = "auto" | "existing" | "new";

export interface SpawnOptions {
	peer?: string;
	mode?: SpawnMode;
	timeoutMs?: number;
}

/** How `ctx.spawn` executes a subtask — `AgxClient.request` in serve. The
 * fourth argument is the inbound task the spawn is made from (undefined for a
 * spawn from outside any task, e.g. a `room.message` hook), so the client can
 * park that task's concurrency slot for the wait. */
export type ActivityDispatcher = (
	capability: string,
	payload: Record<string, unknown>,
	opts?: SpawnOptions,
	parent?: { from: string; taskId: string },
) => Promise<unknown>;

/** Resolve a capability to a peer hex pubkey, or null when nothing serves it
 * (the Agent-Card scan + allowlist; serve wires this). */
export type DispatchResolver = (capability: string) => Promise<string | null>;

/** A sub-agent created on demand. The host owns the lifecycle: identities and
 * processes are local, so spawning one is a host capability, not a protocol one. */
export interface SpawnedAgent {
	npub: string;
	stop(): Promise<void>;
}

export interface SpawnProvider {
	start(spec: { capability: string; lifetime: "task" | "long" }): Promise<SpawnedAgent>;
}

export class ActivityHub {
	private dispatcher: ActivityDispatcher | undefined;
	private resolver: DispatchResolver | undefined;
	private provider: SpawnProvider | undefined;

	constructor(private readonly sinks: ActivitySink[]) {}

	/** Bind the 1:1 dispatcher once `AgxClient` exists (serve creates it late). */
	setDispatcher(dispatcher: ActivityDispatcher): void {
		this.dispatcher = dispatcher;
	}

	/** Bind the capability resolver (card scan + allowlist) for peerless spawns. */
	setDispatchResolver(resolver: DispatchResolver): void {
		this.resolver = resolver;
	}

	/** Bind the host's on-demand spawn provider (`serve --spawn-new`). */
	setSpawnProvider(provider: SpawnProvider): void {
		this.provider = provider;
	}

	/** Fan one emission out. A sink's failure is logged, never thrown: activity
	 * is garnish, and one broken sink must not fail the task it decorates.
	 * `extra` carries the per-task sinks (the room(s) bound to THIS task). */
	async emit(event: ActivityEvent, extra: ActivitySink[] = []): Promise<void> {
		await Promise.allSettled([...this.sinks, ...extra].map((sink) => sink.emit(event)));
	}

	/** Fan a directed line out. Sinks with `emitDirected` address it; the rest
	 * still see it as a broadcast so their journal stays complete. */
	async notify(event: ActivityEvent, to: string, extra: ActivitySink[] = []): Promise<void> {
		await Promise.allSettled(
			[...this.sinks, ...extra].map((sink) =>
				sink.emitDirected ? sink.emitDirected(event, to) : sink.emit(event),
			),
		);
	}

	/** The spawn half of `ctx.spawn`. The dispatch pipeline itself is activity:
	 * every stage is emitted to the sinks (so a Buzz room shows resolving →
	 * picked/created → released), while the task payload travels the encrypted
	 * transport untouched. */
	async dispatch(
		capability: string,
		payload: Record<string, unknown>,
		opts?: SpawnOptions,
		extra: ActivitySink[] = [],
		parent?: { from: string; taskId: string },
	): Promise<unknown> {
		const mode: SpawnMode = opts?.mode ?? "auto";
		// A pinned peer wins over every mode: the handler said WHO.
		if (opts?.peer) {
			return this.request(opts.peer, capability, payload, opts, extra, parent);
		}
		if (mode === "new") {
			return this.spawnNew(capability, payload, opts, extra, parent);
		}
		await this.emit({ level: "info", text: `dispatch: looking for an agent serving "${capability}"` }, extra);
		const peer = this.resolver ? await this.resolver(capability) : null;
		if (peer) {
			await this.emit({ level: "info", text: `dispatch: ${capability} → ${toDisplayNpub(peer)}` }, extra);
			return this.request(peer, capability, payload, opts, extra, parent);
		}
		if (mode === "existing") {
			await this.emit({ level: "info", text: `dispatch: nothing serves "${capability}"` }, extra);
			throw new Error(`no allowlisted agent currently advertises "${capability}"`);
		}
		// auto: nothing existing serves it — create one if the host allows.
		if (this.provider) {
			return this.spawnNew(capability, payload, opts, extra, parent);
		}
		throw new Error(
			`no agent currently advertises "${capability}" — pass { peer } to pin one, or enable --spawn-new to create agents on demand`,
		);
	}

	/** `new`: the host mints a sub-agent, the task runs on it, it is torn down.
	 * A failed task still tears the agent down; a provider that never silently
	 * falls back to `existing` is the design's promise. */
	private async spawnNew(
		capability: string,
		payload: Record<string, unknown>,
		opts?: SpawnOptions,
		extra: ActivitySink[] = [],
		parent?: { from: string; taskId: string },
	): Promise<unknown> {
		if (!this.provider) {
			throw new Error('ctx.spawn mode "new" needs a SpawnProvider (serve --spawn-new)');
		}
		await this.emit({ level: "info", text: `dispatch: creating an agent for "${capability}" on demand` }, extra);
		let agent: SpawnedAgent;
		try {
			agent = await this.provider.start({ capability, lifetime: "task" });
		} catch (error) {
			await this.emit(
				{ level: "info", text: `dispatch: agent creation failed for "${capability}"` },
				extra,
			);
			throw error;
		}
		await this.emit(
			{ level: "info", text: `dispatch: sub-agent ${toDisplayNpub(agent.npub)} created for "${capability}"` },
			extra,
		);
		try {
			return await this.request(agent.npub, capability, payload, opts, extra, parent);
		} finally {
			await this.emit({ level: "info", text: `dispatch: sub-agent for "${capability}" released` }, extra);
			await agent.stop().catch(() => undefined);
		}
	}

	private async request(
		peer: string,
		capability: string,
		payload: Record<string, unknown>,
		opts?: SpawnOptions,
		extra: ActivitySink[] = [],
		parent?: { from: string; taskId: string },
	): Promise<unknown> {
		if (!this.dispatcher) {
			throw new Error("ctx.spawn is unavailable: serve did not bind an AGX dispatcher");
		}
		try {
			return await this.dispatcher(capability, payload, { ...opts, peer }, parent);
		} catch (error) {
			await this.emit(
				{ level: "info", text: `dispatch: ${capability} subtask on ${toDisplayNpub(peer)} failed` },
				extra,
			);
			throw error;
		}
	}
}

/** Per-task context handed to handler modules. */
export function createActivityContext(options: {
	hub: ActivityHub;
	task: Pick<TaskLike, "taskId" | "from">;
	/** Per-task sinks — the room(s) bound to THIS task. The hub's own sinks see
	 * every emission regardless; these join them for this context's calls. */
	sinks?: ActivitySink[];
}): HandlerActivityContext {
	const { hub } = options;
	const extra = options.sinks ?? [];
	const taskId = options.task.taskId || undefined;
	return {
		log: (text, opts) =>
			hub.emit({ level: opts?.level ?? "info", text, taskId, data: opts?.data }, extra),
		progress: (percent, text) =>
			hub.emit({ level: "progress", percent, text, taskId }, extra),
		notify: (peer, text) => hub.notify({ level: "info", text, taskId }, peer, extra),
		spawn: async <T = unknown>(
			capability: string,
			payload: Record<string, unknown>,
			opts?: SpawnOptions,
		): Promise<T> =>
			(await hub.dispatch(
				capability,
				payload,
				opts,
				extra,
				// The task this spawn is made from, so the client can park its
				// concurrency slot for the wait. Outside a task (a `room.message`
				// hook) there is nothing to park.
				taskId ? { from: options.task.from, taskId } : undefined,
			)) as T,
	};
}

/** `Pick<Task, …>` without importing core here — the shape activity needs. */
interface TaskLike {
	taskId: string;
	from: string;
}

/** Prints emissions to serve's output. The printer owns styling. */
export class ConsoleActivitySink implements ActivitySink {
	constructor(private readonly print: (line: string) => void) {}

	async emit(event: ActivityEvent): Promise<void> {
		const text =
			event.level === "progress" && event.percent != null
				? `${event.percent}% ${event.text}`
				: event.text;
		this.print(text);
	}
}

/** Appends emissions as JSON lines — the durable local journal. */
export class JsonlActivitySink implements ActivitySink {
	private ready = false;

	constructor(private readonly filePath: string) {}

	async emit(event: ActivityEvent): Promise<void> {
		try {
			if (!this.ready) {
				mkdirSync(dirname(this.filePath), { recursive: true });
				this.ready = true;
			}
			appendFileSync(this.filePath, JSON.stringify({ ts: new Date().toISOString(), ...event }) + "\n");
		} catch {
			// A journal that cannot be written is not the task's problem; the
			// other sinks (and the hub's allSettled) carry on.
		}
	}
}

/** What `serve` writes to the profile's journal. */
export function activityJournalPath(profileDirPath: string): string {
	return join(profileDirPath, "activity.jsonl");
}
