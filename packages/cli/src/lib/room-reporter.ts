import { postStatus } from "@nostr-agx/buzz";
import type { BuzzClient } from "@nostr-agx/buzz";
import type { ActivityEvent, ActivitySink } from "./activity.js";
import { AgxPublicError, AgxTaskDeclined, type AgxLogger, type Task } from "@nostr-agx/core";
import { oneLineJson } from "./inbound-lines.js";
import { toDisplayNpub } from "./peer.js";
import { warn } from "./output.js";
import type { RoomRecord, RoomStore, RoomTaskState } from "./store/room-store.js";

/**
 * The Buzz adapter of the activity layer: when a task associated with a room
 * moves, a kind 9 status line goes into the Buzz room automatically; handler
 * emissions (`ctx.log`/`ctx.progress`) and directed lines (`ctx.notify`)
 * arrive through the `ActivitySink` interface.
 *
 * The room carries coordination prose only. Every line is human-readable; no
 * task envelope (request, result, cancel, input) is ever posted — the payloads
 * themselves stay on the 1:1 transport, and the buzz package's `postStatus`
 * refuses one even if a handler tries to smuggle it through.
 *
 * Binding: when the profile already maps the channel to a task (`agx room
 * create` wrote it), only that task is reported. Otherwise the FIRST task this
 * serve accepts is bound to the room and remembered in the store, so a worker
 * that was added to someone else's room tracks it without extra setup.
 */

/** Which emissions the room sees. `"all"` is the DEFAULT: the room is the
 * agent's full log — lifecycle, handler lines, and `debug` (an LLM's thinking
 * trace). `"log"` keeps the lifecycle plus info/progress; `"status"` is the
 * lifecycle only. Payload and result values never post regardless. */
export type RoomEvents = "all" | "log" | "status";

export interface RoomStatusReporterOptions {
	client: BuzzClient;
	store: RoomStore;
	/** The mapped room, or null when this serve adopts the channel. */
	record: RoomRecord | null;
	/** The channel id to adopt when no mapping exists yet. */
	channelId: string;
	/** The Buzz relay the room lives on (stored with an adopted mapping). */
	relay: string;
	logger?: AgxLogger;
	/** Emission filter (default `"all"` — the room is the full log). */
	events?: RoomEvents;
	/** The agent's display name, prefixed to every posted line so a human
	 * reads WHO said it without decoding a key. */
	name?: string;
	/** Called when a room post is LOST (refused by the relay, or the publish
	 * failed): the room is the shared record, so a gap must be findable
	 * somewhere durable — serve wires this to stderr AND the activity journal
	 * (activity.jsonl). The reporter's `logger` is off unless --verbose, so
	 * without this a lost received/working/completed line would leave NO
	 * trace anywhere. Default: a plain stderr warning. */
	lost?: (event: ActivityEvent) => void | Promise<void>;
}

/**
 * Whether `serve --room-listen` should hand a room message to the handler's
 * `room.message` hook. Silent for:
 *
 * - the serve's OWN posts (it would answer itself);
 * - task status lines (`working`, `completed`, `handoff`, …), which are one-way
 *   notifications, not prompts;
 * - a line addressed (`to` tag) to a DIFFERENT agent — the addressee alone acts.
 *
 * Reactable: tagless human prose, and `status: agent` coordination lines
 * addressed to this agent (or broadcast to the room). The handler still decides
 * whether to answer by returning `undefined`; serve caps how many replies it
 * posts per run so two agents cannot loop forever.
 */
export function shouldReactToRoomMessage(
	message: { pubkey: string; status: string | null; to?: string | null },
	ownPubkey: string,
): boolean {
	if (message.pubkey === ownPubkey) {
		return false;
	}
	if (message.status !== null && message.status !== "agent") {
		return false;
	}
	return message.to == null || message.to === ownPubkey;
}

/** The longest public error the room repeats: the same cap core puts on the
 * error it sends the peer. */
const MAX_ROOM_FAILURE_REASON = 2000;

/**
 * What the room may say about why a task failed: the same text the peer is
 * sent, never the thrown error itself. A handler error is arbitrary code that
 * may echo the payload or carry hostnames, paths or credentials, and the room
 * is a wider audience than the peer, so:
 *
 * - an `AgxPublicError` posts its message, cut to core's cap;
 * - an `AgxTaskDeclined` posts "declined" (core sends the peer nothing, and
 *   the reason stays local);
 * - anything else posts "handler failed", as the peer sees it.
 *
 * `withhold` (a sender off the allowlist under `--allowed-only`) posts
 * "handler failed" even for a public error, whose text may echo the payload.
 */
export function roomFailureReason(error: unknown, withhold = false): string {
	if (withhold) {
		return "handler failed";
	}
	if (error instanceof AgxTaskDeclined) {
		return "declined";
	}
	if (error instanceof AgxPublicError) {
		const message = error.message;
		if (message.length <= MAX_ROOM_FAILURE_REASON) {
			return message;
		}
		// Never split a surrogate pair at the cut.
		const last = message.charCodeAt(MAX_ROOM_FAILURE_REASON - 1);
		const splitsPair = last >= 0xd800 && last <= 0xdbff;
		return message.slice(0, splitsPair ? MAX_ROOM_FAILURE_REASON - 1 : MAX_ROOM_FAILURE_REASON);
	}
	return "handler failed";
}

export class RoomStatusReporter implements ActivitySink {
	private record: RoomRecord | null;
	private readonly events: RoomEvents;

	constructor(private readonly options: RoomStatusReporterOptions) {
		this.record = options.record;
		this.events = options.events ?? "all";
	}

	/** The display-name prefix (or the text unchanged when no name). */
	private named(text: string): string {
		return this.options.name ? `${this.options.name}: ${text}` : text;
	}

	/** Handler activity: a coordination line in the room, tagged `working` and
	 * scoped to the bound task. It is NOT a task-state change: it must not
	 * overwrite the mirrored state. */
	async emit(event: ActivityEvent): Promise<void> {
		if (this.events === "status") {
			return;
		}
		if (event.level === "debug" && this.events !== "all") {
			return;
		}
		if (!this.appliesToEvent(event)) {
			return;
		}
		await this.line(event.text, "working", undefined);
	}

	/** A directed line (`ctx.notify`): status `agent`, addressed to one peer,
	 * so only that addressee's listener reacts. Always delivered, even under
	 * the `status` filter — an explicit act is not noise. */
	async emitDirected(event: ActivityEvent, to: string): Promise<void> {
		if (!this.appliesToEvent(event)) {
			return;
		}
		await this.line(event.text, "agent", to);
	}

	/** Whether an emission belongs to this room's task. A room-listener context
	 * has no task yet ("unbound"); an unbound room adopts silently. */
	private appliesToEvent(event: ActivityEvent): boolean {
		const bound = this.record?.taskId;
		if (!bound || bound === "unbound") {
			return true;
		}
		return !event.taskId || event.taskId === bound;
	}

	/** Whether this task moves the room. On the first call without a mapping,
	 * the task binds: a local record is written so `agx room list` reflects it. */
	private async applies(task: Pick<Task, "taskId" | "from">): Promise<boolean> {
		// A room-listener context has no task yet: "unbound" is the store's
		// sentinel for a channel adopted before the first task arrives.
		const taskId = task.taskId || "unbound";
		if (this.record) {
			return taskId === this.record.taskId || this.record.taskId === "unbound";
		}
		this.record = this.options.store.upsert({
			channelId: this.options.channelId,
			name: `task:${taskId}:room`,
			taskId,
			topic: null,
			requester: task.from,
			participants: [],
			taskState: null,
			relay: this.options.relay,
		});
		this.options.store.flush();
		return true;
	}

	private async post(
		task: Pick<Task, "taskId" | "from">,
		taskState: RoomTaskState,
		text: string,
	): Promise<void> {
		if (!(await this.applies(task))) {
			return;
		}
		try {
			// No `task` tag: see line() — the app's thread drops task-tagged
			// kind-9s; the channel↔task correlation lives in the store.
			const posted = await postStatus(this.options.client, {
				h: this.record!.channelId,
				text: this.named(text),
				status: taskState,
			});
			if (posted.ok) {
				this.options.store.setTaskState(this.record!.channelId, taskState);
				this.options.store.flush();
			} else {
				this.options.logger?.warn?.("room status refused by the relay", {
					status: taskState,
					message: posted.message,
				});
				await this.lost(
					`room post LOST: the relay refused the "${taskState}" line for task ${task.taskId} (${posted.message})`,
					{ status: taskState, taskId: task.taskId },
				);
			}
		} catch (error) {
			// A room post is coordination garnish: a relay blip must never fail the
			// task it decorates. Logged; the 1:1 exchange is unaffected.
			const message = error instanceof Error ? error.message : String(error);
			this.options.logger?.warn?.("room status post failed", {
				status: taskState,
				error: message,
			});
			await this.lost(
				`room post LOST: the "${taskState}" line for task ${task.taskId} never reached the room (${message})`,
				{ status: taskState, taskId: task.taskId },
			);
		}
	}

	async received(task: Pick<Task, "taskId" | "capability" | "from">): Promise<void> {
		await this.post(task, "received", `→ received task ${task.taskId} (${task.capability}) from ${toDisplayNpub(task.from)}`);
	}

	async working(task: Pick<Task, "taskId" | "capability" | "from">): Promise<void> {
		await this.post(task, "working", `⚙ working on task ${task.taskId} (${task.capability})`);
	}

	async inputRequired(task: Pick<Task, "taskId" | "from">, prompt: string): Promise<void> {
		await this.post(task, "input-required", `? input required for task ${task.taskId}: ${prompt}`);
	}

	async handedTo(task: Pick<Task, "taskId" | "from">, npub: string): Promise<void> {
		await this.post(task, "handed-off", `→ handed to ${toDisplayNpub(npub)} (task ${task.taskId})`);
	}

	async completed(task: Pick<Task, "taskId" | "capability" | "from">, output: unknown): Promise<void> {
		// The room learns THAT the task completed, not WHAT it produced: the
		// result itself travelled the 1:1 transport, and echoing it (or any
		// payload-derived value) here would put payload content into the room.
		void output;
		await this.post(task, "completed", `✓ completed task ${task.taskId} — result published on the 1:1 transport`);
	}

	/** `reason` is posted as is: pass {@link roomFailureReason}'s text, never a
	 * thrown error's message. */
	async failed(task: Pick<Task, "taskId" | "from">, reason: string): Promise<void> {
		await this.post(task, "failed", `✗ failed task ${task.taskId}: ${reason}`);
	}

	/** A serve-owned one-way event (startup, denials, dispatch, spawn lifecycle).
	 * Status `info` — never `agent`, so no listener treats it as a prompt — and
	 * never a task-state change. */
	async note(text: string): Promise<void> {
		await this.line(text, "info", undefined);
	}

/** Post an arbitrary coordination line (handler activity, a directed line,
 * the listener's reply). Not a task-state change: never overwrites the
 * mirrored state.
 *
 * NOTE: posts deliberately carry NO `task` tag. The Buzz app's channel thread
 * does not render task-tagged kind-9s (observed live: the only message a
 * staffed human sees is one posted without the tag). Correlation stays in the
 * local room store, which maps channel ↔ task; the wire carries `h`, `status`
 * and optional `to`. */
private async line(text: string, status: string, to?: string): Promise<void> {
	const channelId = this.record?.channelId ?? this.options.channelId;
	try {
		const posted = await postStatus(this.options.client, {
			h: channelId,
			text: this.named(text),
			status,
			to,
		});
			if (!posted.ok) {
				this.options.logger?.warn?.("room line refused by the relay", {
					status,
					message: posted.message,
				});
				await this.lost(`room post LOST: the relay refused a "${status}" line (${posted.message})`, { status });
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			this.options.logger?.warn?.("room line post failed", {
				status,
				error: message,
			});
			await this.lost(`room post LOST: a "${status}" line never reached the room (${message})`, { status });
		}
	}

	/** Record a LOST room post: stderr (always) and — when serve wired it — the
	 * durable activity journal, so a gap in the room's trail is findable. */
	private async lost(text: string, data: Record<string, unknown>): Promise<void> {
		const event: ActivityEvent = { level: "info", text, data };
		if (this.options.lost) {
			await this.options.lost(event);
			return;
		}
		warn(text);
	}
}
