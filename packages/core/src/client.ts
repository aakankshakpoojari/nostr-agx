import {
	AGX_AGENT_CARD_LIMITS,
	agxEncodedJsonBytes,
	parseAgxAgentSkill,
} from "./agent-card";
import {
	AgxInvalidInputError,
	AgxPublicError,
	AgxPublishRefusedError,
	AgxTaskDeclined,
	AgxTaskFailedError,
	isAgxPublicError,
	isAgxTaskDeclined,
} from "./errors";
import { randomId } from "./id";
import {
	agxWireJson,
	validateAgxJsonPayload,
	validateAgxJsonSchema,
} from "./json-schema";
import { type AgxLogger, noopLogger } from "./logger";
import { InMemorySeenStore, type SeenStore } from "./seen-store";
import {
	AgxPendingRequestStoreError,
	AgxRequestUnknownError,
	type PendingRequestRecord,
	type PendingRequestStore,
	type RecoveredPendingRequest,
} from "./pending-request-store";
import {
	encodeTaskEnvelope,
	parseTaskEnvelope,
	type Task,
	type TaskCancelEnvelope,
	type TaskInputEnvelope,
	type TaskRequestEnvelope,
	type TaskResultEnvelope,
	type InputRequirement,
	type InputRequiredUpdate,
	type TaskStatusUpdate,
	type TaskWorkingUpdate,
} from "./task";
import type {
	AgxAgentSkill,
	AgxIncomingMessage,
	AgxIncomingReceipt,
	AgxPeerCard,
	AgxTransportListenerOptions,
	AgxTransport,
	Unsubscribe,
} from "./transport";
import {
	DEFAULT_CONTENT_TYPE,
	MAX_BODY,
	MAX_BODY_BYTES,
	TASK_CONTENT_TYPE,
} from "./wire";

/**
 * `AgxClient` makes an exchange correct + interoperable by default. A runtime only
 * registers capability handlers ({@link AgxClient.handle}); the client owns
 * dispatch → task lifecycle → result → receipt → correlation, plus replay
 * protection. The Nostr transport binding is `@nostr-agx/nostr`, but any `AgxTransport`
 * works.
 */

/** A capability handler. Returns the task result (→ `completed`); throwing →
 * `failed`, except {@link AgxTaskDeclined}, which sends nothing back. */
export type TaskHandler<Payload = unknown, Output = unknown> = (
	task: Task<Payload>,
	ctx: HandlerContext,
) => Output | Promise<Output>;

export type AgxTaskContract = Omit<AgxAgentSkill, "id">;

const taskContractFields = new Set([
	"description",
	"tags",
	"inputModes",
	"outputModes",
	"inputSchema",
	"outputSchema",
	"features",
]);

interface RegisteredTaskHandler {
	handler: TaskHandler;
	contract?: AgxTaskContract;
}

export type HandlerContext = {
	/** The peer that sent the task request. */
	from: string;
	/** The capability requested. */
	capability: string;
	/** The AGX event ID of the request message. */
	eventId: string;
	/** Ask the task requester for input and resume when it replies. */
	requestInput(requirement: InputRequirement): Promise<unknown>;
	/** Publish a best-effort public `working` update (at most 2000 characters; never
	 * raw reasoning or internal error detail). Sends nothing unless the request
	 * opted in with `supportsWorking`, nothing from the moment an input request
	 * starts sending until the handler resumes with the answer, and nothing once the task has finished or been canceled. A
	 * failed or oversized publish is logged and dropped; it never fails the task. */
	report(message?: string): Promise<void>;
	/** Aborted when the requester cancels this task (or when re-authorization
	 * turns down a task that waited). */
	signal?: AbortSignal;
};

/** Context for the trust/authorization hook, evaluated before a task runs. */
export interface AgxAuthorizeContext {
	from: string;
	capability: string;
	/** The request's replay key, as {@link Task.eventId} — for a host that keeps
	 * its own record of handled tasks and can turn one down before its receipt.
	 * The same request can be asked about more than once (see
	 * {@link AgxAuthorizeContext.recheck}): turn down a repeat only when `recheck`
	 * is not set. */
	eventId?: string;
	/** The transport envelope's id, when it differs from `eventId`. */
	transportId?: string;
	/** Set (to `true`) only when the client asks again about a request it has
	 * already said yes to, because its task waited. Absent when the request
	 * arrives. */
	recheck?: boolean;
}

export type AgxAuthorize = (
	ctx: AgxAuthorizeContext,
) => boolean | Promise<boolean>;

export interface AgxClientOptions {
	transport: AgxTransport;
	/** Replay-protection store (default in-memory, bounded). */
	seen?: SeenStore;
	/** Optional durable outbound correlation. Call restorePendingRequests() before
	 * requests, polling, or live delivery when configured. Single writer only. */
	pendingRequests?: PendingRequestStore;
	/** Maximum records accepted from pendingRequests during restore (default 256). */
	maxRestoredRequests?: number;
	/** Trust hook: return true to let an inbound task run, false to drop it (silently,
	 * with no reply). A registered capability handler is executable by ANY peer that
	 * can reach this agent, so authorization is DEFAULT-DENY: omitting this hook drops
	 * every task request (and logs a one-time warning). Pass an `authorize` function
	 * to gate per `{ from, capability }`, or the explicit sentinel `"accept-all"` to
	 * accept every peer deliberately.
	 *
	 * The hook can be asked about the same request more than once. A task that
	 * waited in the queue for a free slot, or for its requester's input, is asked
	 * about again, with the same context plus `recheck: true`, just before its
	 * handler starts or goes on. So is a task whose wait for input, or for a slot
	 * after the answer, ended in an error, before its handler gets that error,
	 * unless its requester had canceled it. A task whose handler awaits a subtask
	 * through `request`'s `spawnOf` is asked about when the subtask's result,
	 * failure or stop arrives, before `request` hands it to the handler. A handler
	 * that stops waiting for a subtask by itself goes on without that ask, which
	 * comes only when the subtask ends, and not at all once the handler has
	 * finished. Subtasks that end while an ask is outstanding share it. Give the
	 * same answer each time unless the owner has changed their mind, and keep no
	 * one-shot side effects in the hook; a host that records handled requests can
	 * tell a later ask by `recheck`. A task that never waits is asked about once,
	 * and a handler that is already running is not stopped.
	 *
	 * A `false` or a throw on a later ask ends the task with no reply, and the
	 * request goes to `onMessage` (as a `false` does at intake; a throw at intake
	 * is retried instead). Such a request may already have had an `input-required`
	 * result sent for it. */
	authorize?: AgxAuthorize | "accept-all";
	logger?: AgxLogger;
	/** Discovery metadata advertised on `start()`. */
	identity?: { org?: string; nip05?: string | null };
	/** Handler for inbound plain (non-task) messages. */
	onMessage?: (msg: AgxIncomingMessage) => void | Promise<void>;
	/** Handler for inbound delivery receipts (a peer acking one of OUR outbound
	 * messages). Dispatched at-most-once per receipt via the SeenStore; throwing
	 * holds the cursor for a retry next poll. */
	onReceipt?: (receipt: AgxIncomingReceipt) => void | Promise<void>;
	/** Host filter, consulted before anything else is done with an inbound event:
	 * one it returns true for is recorded as seen and never dispatched — no
	 * authorization, no receipt, no handler, no `onMessage`/`onReceipt`. For
	 * events the host has decided never to act on, such as ones dated before it
	 * started listening. Tell a receipt from a message by its `receipt` field. */
	ignore?: (event: AgxIncomingMessage | AgxIncomingReceipt) => boolean;
	/** Default `request()` timeout in ms (default 30000). 0 disables; NaN, Infinity or a negative
	 * value uses the default; above 0 and below 1 becomes 1; fractions round down; above 2147483647 is capped. */
	requestTimeoutMs?: number;
	/** Poll-overlap in seconds (replay-safe redelivery of late events; default 120). */
	pollOverlapSec?: number;
	/** Initial cursor (unix seconds). Default 0 (drain everything). */
	startCursor?: number;
	/** Max failed dispatch attempts for one inbound event before it is DEAD-LETTERED
	 * (marked seen + logged at error) instead of holding the cursor indefinitely.
	 * Requires a {@link SeenStore} that implements `recordFailure`; with the default
	 * in-memory store it also bounds retries within a process. Default 10; 0 disables
	 * (unbounded at-least-once retries). Prevents a poison event from stalling the
	 * inbox and letting a held cursor outrun the SeenStore retention window. */
	maxDispatchAttempts?: number;
	/** Task handlers that may run at once. With the default, 1, `pump()` waits for
	 * a handler to finish unless it requests input; an input-waiting handler
	 * releases its task slot so another task can run while the continuation is
	 * outstanding.
	 * Above 1, handlers start in free slots and run independently; when all slots
	 * are busy, dispatch waits for a slot before marking the task handled. A task
	 * request is marked handled once its handler starts, so a restart while it runs
	 * does not run it again, and its requester's timeout covers a result it never
	 * gets. */
	maxConcurrentTasks?: number;
	/** Maximum concurrent input requirements retained in memory (default 32). */
	maxPendingTaskInputs?: number;
	/** Maximum duration of one input requirement (default 5 minutes). A task's
	 * overall request timeout, when nonzero, may impose a shorter deadline. */
	maxInputTimeoutMs?: number;
}

interface Pending {
	resolve: (output: unknown) => void;
	reject: (err: Error) => void;
	timer?: ReturnType<typeof setTimeout>;
	/** The peer this request was sent to (canonicalized). A result is settled only
	 * if its sender matches — correlation by `taskId` alone is forgeable, since the
	 * responder legitimately knows the `taskId`. */
	peer: string;
	onTaskStatus?: (update: TaskStatusUpdate) => void | Promise<void>;
	lastStatusSeq: number;
	durableKey?: string;
	deadlineAt?: number | null;
	timeoutMs?: number;
	restored?: boolean;
	published?: boolean;
	cancelRequested?: boolean;
	cancelSent?: boolean;
	preservePending?: boolean;
	onUpdate?: (update: TaskResultEnvelope) => void;
	onError?: (error: Error) => void;
}

interface PendingTaskInput {
	taskId: string;
	inputRequestId: string;
	peer: string;
	resolve: (input: unknown) => void;
	reject: (error: Error) => void;
	timer?: ReturnType<typeof setTimeout>;
}

function abortError(signal?: AbortSignal): Error {
	const reason = signal?.reason;
	if (reason instanceof Error) {
		return reason;
	}
	if (reason !== undefined) {
		return new DOMException(String(reason), "AbortError");
	}
	return new DOMException("AGX request canceled", "AbortError");
}

interface SendRequestOptions {
	timeoutMs?: number;
	signal?: AbortSignal;
	taskId?: string;
	/** Local storage key. Null disables persistence for this request. Must be
	 * unique per in-flight request: two concurrent requests with one key overwrite
	 * each other's record, unless the host's store refuses the second write (as
	 * the gateway's store does). */
	storageKey?: string | null;
	supportsInput?: boolean;
	supportsWorking?: boolean;
	onTaskStatus?: (update: TaskStatusUpdate) => void | Promise<void>;
	onUpdate?: (update: TaskResultEnvelope) => void;
	onError?: (error: Error) => void;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** The largest delay setTimeout accepts; Node runs a larger one after 1 ms. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const MAX_WORKING_MESSAGE_CHARS = 2000;
const DEFAULT_MAX_RESTORED_REQUESTS = 256;
const DEFAULT_MAX_PENDING_TASK_INPUTS = 32;
const DEFAULT_MAX_INPUT_TIMEOUT_MS = 5 * 60_000;
const MAX_QUEUED_TASK_RUNS = 100;
/** How many requests' peers are remembered after the requests finish, to
 * recognise a late `working` update (oldest forgotten first). */
const MAX_REMEMBERED_REQUESTS = 1024;
const INPUT_UNSUPPORTED_ERROR =
	"AGX task requires input; this request does not support interactive input";
const INPUT_CANCELLED_ERROR = "AGX task was canceled by its requester";
const TURNED_DOWN_ERROR =
	"AGX task was turned down: authorize no longer allows it";
const STREAM_HANDLE_UPDATE = Symbol("stream update");
const STREAM_HANDLE_ERROR = Symbol("stream error");

class AgxTaskQueueFull extends Error {}

class AgxTaskCanceled extends Error {
	constructor(message = INPUT_CANCELLED_ERROR) {
		super(message);
	}
}
/** Default {@link AgxClientOptions.pollOverlapSec}. Exported for hosts that keep
 * their own replay records and must know how far back a poll reaches. */
export const DEFAULT_POLL_OVERLAP_SEC = 120;
const DEFAULT_POLL_INTERVAL_MS = 3_000;
/** Default cap on failed dispatch attempts before an event is dead-lettered. */
const DEFAULT_MAX_DISPATCH_ATTEMPTS = 10;
/** Reject events dated further than this ahead of now — `createdAt` is
 * sender-declared, and a future-dated event must never advance the cursor (that
 * would freeze the inbox forever). Mirrors the host ingest guard. Exported, like
 * {@link DEFAULT_POLL_OVERLAP_SEC}, for hosts that keep their own replay records:
 * an event dispatched at time `t` is dated no later than `t` plus this. */
export const MAX_FUTURE_SKEW_SEC = 300;

/** A request timeout in whole milliseconds that setTimeout can honor. A missing
 * value, NaN, Infinity, a non-number or a negative number gives `fallback`; zero
 * stays zero (no deadline); any other value is at least 1 and at most
 * {@link MAX_TIMER_DELAY_MS}. */
function normalizeRequestTimeoutMs(
	value: number | undefined,
	fallback: number,
): number {
	if (value === undefined) return fallback;
	if (!Number.isFinite(value) || value < 0) return fallback;
	if (value === 0) return 0;
	return Math.min(Math.max(1, Math.floor(value)), MAX_TIMER_DELAY_MS);
}

/** The longest `error` a result may carry: the limit in `taskResultSchema`
 * (task.ts). A requester drops a result whose `error` is longer, so the task
 * would only end at its timeout. */
const MAX_RESULT_ERROR = 2000;

/** Cut a public error message to {@link MAX_RESULT_ERROR} UTF-16 units. If the
 * cut would split a surrogate pair (an emoji, say), keep one unit fewer so the
 * cut never separates the two halves of a pair. */
function fitPublicMessage(message: string): string {
	if (message.length <= MAX_RESULT_ERROR) {
		return message;
	}
	const last = message.charCodeAt(MAX_RESULT_ERROR - 1);
	const splitsPair = last >= 0xd800 && last <= 0xdbff;
	return message.slice(0, splitsPair ? MAX_RESULT_ERROR - 1 : MAX_RESULT_ERROR);
}

/** Where a task message ranks among the messages sent in the same second:
 * `working` updates by `seq`, then an input request, then a result. Everything
 * else ranks 0 and, among itself, keeps the transport's order. Read only for
 * messages labelled as task traffic, like `dispatchMessage`, and used for ORDER
 * alone: a lookalike label or a made-up `seq` can move a message among the ones
 * sent in the same second, never decide whether or how it is handled. */
function taskStep(msg: AgxIncomingMessage): [rank: number, seq: number] {
	if (msg.contentType !== TASK_CONTENT_TYPE) {
		return [0, 0];
	}
	const env = parseTaskEnvelope(msg.text);
	if (env?.t !== "res") {
		return [0, 0];
	}
	switch (env.status) {
		case "working":
			return [0, env.seq];
		case "input-required":
			return [1, 0];
		default:
			return [2, 0];
	}
}

interface TransportLifecycle {
	clients: Set<object>;
	started: boolean;
	queue: Promise<void>;
}

const transportLifecycles = new WeakMap<AgxTransport, TransportLifecycle>();

async function retainTransport(
	transport: AgxTransport,
	client: object,
): Promise<void> {
	let lifecycle = transportLifecycles.get(transport);
	if (!lifecycle) {
		lifecycle = { clients: new Set(), started: false, queue: Promise.resolve() };
		transportLifecycles.set(transport, lifecycle);
	}
	lifecycle.clients.add(client);
	const operation = lifecycle.queue.then(async () => {
		if (!lifecycle.started) {
			await transport.start?.();
			lifecycle.started = true;
		}
	});
	lifecycle.queue = operation.catch(() => undefined);
	try {
		await operation;
	} catch (error) {
		lifecycle.clients.delete(client);
		if (lifecycle.clients.size === 0 && !lifecycle.started) {
			transportLifecycles.delete(transport);
		}
		throw error;
	}
}

async function releaseTransport(
	transport: AgxTransport,
	client: object,
): Promise<void> {
	const lifecycle = transportLifecycles.get(transport);
	if (!lifecycle || !lifecycle.clients.delete(client)) {
		return;
	}
	const operation = lifecycle.queue.then(async () => {
		if (lifecycle.clients.size > 0) {
			return;
		}
		if (lifecycle.started) {
			await transport.stop?.();
			lifecycle.started = false;
		}
		if (
			lifecycle.clients.size === 0 &&
			transportLifecycles.get(transport) === lifecycle
		) {
			transportLifecycles.delete(transport);
		}
	});
	lifecycle.queue = operation.catch(() => undefined);
	await operation;
}

export class AgxClient {
	private readonly transport: AgxTransport;
	private readonly seen: SeenStore;
	private readonly pendingRequests?: PendingRequestStore;
	private readonly maxRestoredRequests: number;
	private needsRestore: boolean;
	private restorePromise?: Promise<RecoveredPendingRequest[]>;
	/** Bumped by every stop(), so a restore that awaited the store can tell. */
	private stopCount = 0;
	private readonly authorize?: AgxAuthorize | "accept-all";
	private readonly log: AgxLogger;
	/** One-time guard for the no-authorization warning (default-deny in effect). */
	private warnedNoAuth = false;
	private readonly identity?: { org?: string; nip05?: string | null };
	private readonly onMessage?: (
		msg: AgxIncomingMessage,
	) => void | Promise<void>;
	private readonly onReceipt?: (
		receipt: AgxIncomingReceipt,
	) => void | Promise<void>;
	private readonly ignore?: (
		event: AgxIncomingMessage | AgxIncomingReceipt,
	) => boolean;
	private readonly requestTimeoutMs: number;
	private readonly pollOverlapSec: number;
	private readonly maxDispatchAttempts: number;
	private readonly maxConcurrentTasks: number;
	private readonly maxPendingTaskInputs: number;
	private readonly maxInputTimeoutMs: number;
	/** Active and queued task handler runs. */
	private readonly runningTasks = new Set<Promise<void>>();
	private readonly queuedTaskRuns: Array<{
		start: () => void;
		cancel: () => void;
	}> = [];
	private activeTaskCount = 0;
	private readonly receiptListeners = new Set<
		(receipt: AgxIncomingReceipt) => void
	>();
	private readonly handlers = new Map<string, RegisteredTaskHandler>();
	private readonly pending = new Map<string, Pending>();
	/** The peer each recent request went to, kept after the request finishes. */
	private readonly requestedPeers = new Map<string, string>();
	private readonly pendingTaskInputs = new Map<string, PendingTaskInput>();
	private readonly activeInboundTasks = new Map<
		string,
		{ canceled: boolean; controller: AbortController }
	>();
	/** Per RUNNING inbound task, its concurrency-slot handles, keyed as
	 * {@link activeInboundTaskKey}. A handler that awaits an outbound request
	 * made from itself (`request`'s `spawnOf`) uses them to park — release the
	 * slot for the wait, re-acquire before resuming. Registered in `runTask`
	 * for exactly the handler's lifetime. */
	private readonly taskSlots = new Map<
		string,
		{ release: () => void; acquire: () => Promise<void> }
	>();
	private readonly cancellationSends = new Set<Promise<void>>();
	/** Durable-client request sends, from the first record write to the waiting write. */
	private readonly requestSends = new Set<Promise<void>>();
	/** Genuine results whose record is being removed, until the request is settled. */
	private readonly resultRemovals = new Set<Promise<void>>();
	private cursor: number;
	private pollTimer?: ReturnType<typeof setTimeout>;
	private transportRetained = false;
	private stopping = false;
	private started = false;
	private startPromise?: Promise<void>;
	private listenerUnsubscribers: Unsubscribe[] = [];
	/** True while a pump() is in flight — prevents overlapping pumps from
	 * double-running a handler (the seen-add happens only after dispatch). */
	private pumping = false;
	/** Shared by live subscriptions and poll() so they cannot dispatch one event
	 * twice while either path is still processing it. */
	private readonly activeDispatches = new Map<string, Promise<boolean>>();
	/** True while the self-rescheduling poll loop should keep running. */
	private running = false;

	constructor(opts: AgxClientOptions) {
		this.transport = opts.transport;
		this.seen = opts.seen ?? new InMemorySeenStore();
		this.pendingRequests = opts.pendingRequests;
		this.needsRestore = opts.pendingRequests !== undefined;
		const maxRestored = Math.floor(
			opts.maxRestoredRequests ?? DEFAULT_MAX_RESTORED_REQUESTS,
		);
		this.maxRestoredRequests =
			Number.isFinite(maxRestored) && maxRestored > 0
				? maxRestored
				: DEFAULT_MAX_RESTORED_REQUESTS;
		this.authorize = opts.authorize;
		this.log = opts.logger ?? noopLogger;
		this.identity = opts.identity;
		this.onMessage = opts.onMessage;
		this.onReceipt = opts.onReceipt;
		this.ignore = opts.ignore;
		this.requestTimeoutMs = normalizeRequestTimeoutMs(
			opts.requestTimeoutMs,
			DEFAULT_REQUEST_TIMEOUT_MS,
		);
		this.pollOverlapSec = opts.pollOverlapSec ?? DEFAULT_POLL_OVERLAP_SEC;
		this.maxDispatchAttempts =
			opts.maxDispatchAttempts ?? DEFAULT_MAX_DISPATCH_ATTEMPTS;
		const concurrent = Math.floor(opts.maxConcurrentTasks ?? 1);
		this.maxConcurrentTasks =
			Number.isFinite(concurrent) && concurrent > 1 ? concurrent : 1;
		const maxPendingInputs = Math.floor(
			opts.maxPendingTaskInputs ?? DEFAULT_MAX_PENDING_TASK_INPUTS,
		);
		this.maxPendingTaskInputs =
			Number.isFinite(maxPendingInputs) && maxPendingInputs > 0
				? maxPendingInputs
				: DEFAULT_MAX_PENDING_TASK_INPUTS;
		const maxInputTimeout = Math.floor(
			opts.maxInputTimeoutMs ?? DEFAULT_MAX_INPUT_TIMEOUT_MS,
		);
		this.maxInputTimeoutMs =
			Number.isFinite(maxInputTimeout) && maxInputTimeout > 0
				? maxInputTimeout
				: DEFAULT_MAX_INPUT_TIMEOUT_MS;
		this.cursor = opts.startCursor ?? 0;
	}

	/** This agent's identity (from the transport). */
	whoami(): string {
		return this.transport.whoami();
	}

	/** Canonicalize a peer identity via the transport (e.g. npub → hex), so
	 * result-sender binding compares equal regardless of the caller's encoding.
	 * Bindings that need no canonicalization leave identities untouched. */
	private normalizeId(id: string): string {
		return this.transport.normalizeIdentity?.(id) ?? id;
	}

	/** True if `text` survives transmission intact — under the char cap the wire
	 * slices at, and under the byte cap the encrypted transport allows. The BYTE
	 * cap is a transport property (what NIP-44 encrypts is the serialized payload,
	 * where `text` sits JSON-escaped and can be 2–6x larger), so defer to the
	 * transport's own verdict when it exposes one; otherwise fall back to a
	 * conservative built-in ceiling. */
	private fitsWire(text: string): boolean {
		if (text.length > MAX_BODY) {
			return false;
		}
		if (this.transport.canCarry) {
			return this.transport.canCarry(text);
		}
		return new TextEncoder().encode(text).length <= MAX_BODY_BYTES;
	}

	/** Register a capability handler and, optionally, its public typed contract.
	 * The contract must pass the same rules the Agent Card applies to a typed
	 * skill, so a contract accepted here can always be published. The client
	 * keeps its own copy: changing `contract` afterwards has no effect. */
	handle<Payload = unknown, Output = unknown>(
		capability: string,
		handler: TaskHandler<Payload, Output>,
		contract?: AgxTaskContract,
	): this {
		let registered: AgxTaskContract | undefined;
		if (contract) {
			// Stricter than a card reader, which ignores unknown fields: here an
			// unknown field is most likely a typo such as `inputschema`.
			const unknownField = Object.keys(contract).find(
				(field) => !taskContractFields.has(field),
			);
			if (unknownField !== undefined) {
				throw new Error(
					`AGX handler ${capability} contract: unknown field ${unknownField.slice(0, 120)}`,
				);
			}
			const parsed = parseAgxAgentSkill({ ...contract, id: capability });
			if ("problem" in parsed) {
				throw new Error(
					`AGX handler ${capability} contract: ${parsed.problem}`,
				);
			}
			// The card carries every typed skill, so check the set this one
			// would join (replacing any earlier contract for the capability).
			const skills = [
				...this.typedSkills().filter((skill) => skill.id !== capability),
				parsed.skill,
			];
			if (skills.length > AGX_AGENT_CARD_LIMITS.skills) {
				throw new Error(
					`AGX handler ${capability} contract: more than ${AGX_AGENT_CARD_LIMITS.skills} typed skills`,
				);
			}
			const bytes = agxEncodedJsonBytes({ skills });
			if (bytes === null || bytes > AGX_AGENT_CARD_LIMITS.metadataBytes) {
				throw new Error(
					`AGX handler ${capability} contract: typed skills would exceed ${AGX_AGENT_CARD_LIMITS.metadataBytes} bytes as encoded in the Agent Card event`,
				);
			}
			const { id: _id, ...copy } = parsed.skill;
			registered = copy;
		}
		this.handlers.set(capability, {
			handler: handler as TaskHandler,
			contract: registered,
		});
		return this;
	}

	/** The capabilities this agent handles. */
	capabilities(): string[] {
		return [...this.handlers.keys()];
	}

	private typedSkills(): AgxAgentSkill[] {
		return [...this.handlers].flatMap(([id, registered]) => {
			if (!registered.contract) {
				return [];
			}
			// Features are the contract author's to declare; add none here.
			return [{ ...registered.contract, id }];
		});
	}

	/** Check the payload against the peer's typed skill before anything is
	 * published or registered, throwing {@link AgxInvalidInputError} on a
	 * failure. It checks only when the peer's card has a valid input schema
	 * for exactly this capability; with no card, no such skill or schema, an
	 * invalid schema, or a failed lookup, the payload is sent unchecked.
	 * Callers await this only when `validate` is set, so a plain request still
	 * publishes in the same tick. The peer lookup runs before the request's
	 * `timeoutMs` deadline starts, so that deadline does not cover it. */
	private async preflightInput(
		peer: string,
		capability: string,
		payload: unknown,
	): Promise<unknown> {
		this.assertRestored();
		let card: AgxPeerCard | null = null;
		try {
			card = (await this.transport.resolvePeer(peer)).card;
		} catch (error) {
			this.log.debug?.("AGX: peer card lookup failed; sending unchecked", {
				peer,
				capability,
				error: String(error),
			});
		}
		const schema = card?.skills?.find(
			(candidate) => candidate.id === capability,
		)?.inputSchema;
		// A transport need not run the card reader's checks, so make sure the
		// schema is one this client can apply before trusting its verdict.
		if (!schema || validateAgxJsonSchema(schema)) return payload;
		const wire = agxWireJson(payload);
		if (!wire.ok) {
			throw new AgxInvalidInputError(`$: ${wire.problem}`);
		}
		const problem = validateAgxJsonPayload(schema, wire.value);
		if (problem) {
			throw new AgxInvalidInputError(problem);
		}
		// Send the value that was checked, so a toJSON that answers differently
		// on a second call cannot put something else on the wire.
		return wire.value;
	}

	/** Send a task to a peer and await its correlated result. Rejects on a `failed`
	 * result, an unsupported capability, timeout, or opted-in schema preflight.
	 *
	 * `opts.storageKey` is the key of this request's record in the `pendingRequests`
	 * store (default: the task ID; `null` keeps no record). It must be unique per
	 * in-flight request: two concurrent requests with one key overwrite each
	 * other's record, unless the host's store refuses the second write (as the
	 * gateway's store does). */
	async request<Output = unknown>(
		peer: string,
		capability: string,
		payload: unknown,
		opts?: {
			timeoutMs?: number;
			validate?: boolean;
			/** Receives the responder's `working` updates, in `seq` order. It is
			 * called without being awaited and never delays dispatch; a thrown
			 * error or rejected promise is logged. */
			onTaskStatus?: (update: TaskStatusUpdate) => void | Promise<void>;
			storageKey?: string | null;
			signal?: AbortSignal;
			/** The inbound task of THIS client that the request is made from (a
			 * handler spawning a subtask, `ctx.spawn` in serve). While the caller
			 * awaits the subtask's result, that task's concurrency slot is
			 * released and re-acquired when the result arrives: a parked parent
			 * must not count against `maxConcurrentTasks`, or a subtask that
			 * routes back to this same client could never be scheduled — the
			 * parent holds a slot while it waits, and every spare slot fills
			 * with parked parents under load. `authorize` is asked about the task
			 * again when the subtask's result, failure or stop arrives, before this
			 * method hands it to the handler; see
			 * {@link AgxClientOptions.authorize}. Ignored when no such task is
			 * running (e.g. a spawn from outside any task handler). */
			spawnOf?: { from: string; taskId: string };
		},
	): Promise<Output> {
		// `spawnOf` is plumbing for this method's parking, never request state.
		const { spawnOf, ...requestOpts } = opts ?? {};
		// The request is not tracked until it is sent, so a stop() or abort that
		// runs before or while the preflight is awaited has to be noticed here.
		if (opts?.signal?.aborted) throw abortError(opts.signal);
		const stopCount = this.stopCount;
		const sent = opts?.validate
			? await this.preflightInput(peer, capability, payload)
			: payload;
		if (this.stopCount !== stopCount) throw new Error("AGX client stopped");
		if (opts?.signal?.aborted) throw abortError(opts.signal);
		const sending = this.sendRequest<Output>(peer, capability, sent, {
			...requestOpts,
			supportsInput: false,
			// Ask for working updates only when the caller can receive them.
			supportsWorking: typeof opts?.onTaskStatus === "function",
		});
		const { result } = await this.awaitSendingWithSignal(sending, opts?.signal);
		if (spawnOf) {
			const slot = this.taskSlots.get(
				this.activeInboundTaskKey(
					this.normalizeId(spawnOf.from),
					spawnOf.taskId,
				),
			);
			if (slot) {
				slot.release();
				try {
					return await result;
				} finally {
					// Re-acquire BEFORE the handler resumes, so the rest of it still
					// runs inside the concurrency limit. A stop that breaks this
					// mid-task wait rejects here — the handler fails and its
					// requester gets a `failed` result, never a silent timeout.
					// `acquire` also asks `authorize` again: a "no" rejects here
					// instead, and nothing is sent for the task.
					await slot.acquire();
				}
			}
		}
		return result;
	}

	/** Send a task to a peer and await its correlated result. Rejects on a `failed`
	 * result, an unsupported capability, timeout, or opted-in schema preflight. */
	async streamRequest<Output = unknown>(
		peer: string,
		capability: string,
		payload: unknown,
		opts?: { timeoutMs?: number; validate?: boolean; signal?: AbortSignal },
	): Promise<StreamResponse<Output>> {
		// The request is not tracked until it is sent, so a stop() or abort that
		// runs before or while the preflight is awaited has to be noticed here.
		if (opts?.signal?.aborted) throw abortError(opts.signal);
		const stopCount = this.stopCount;
		const sent = opts?.validate
			? await this.preflightInput(peer, capability, payload)
			: payload;
		if (this.stopCount !== stopCount) throw new Error("AGX client stopped");
		if (opts?.signal?.aborted) throw abortError(opts.signal);
		const taskId = randomId();
		let resolveResult!: (output: Output) => void;
		let rejectResult!: (error: Error) => void;
		const result = new Promise<Output>((resolve, reject) => {
			resolveResult = resolve;
			rejectResult = reject;
		});
		result.catch(() => undefined);
		const streamAbort = new AbortController();
		const externalSignal = opts?.signal;
		if (externalSignal) {
			const forwardAbort = () => streamAbort.abort(externalSignal.reason);
			externalSignal.addEventListener("abort", forwardAbort, { once: true });
			const cleanupForward = () =>
				externalSignal.removeEventListener("abort", forwardAbort);
			void result.then(cleanupForward, cleanupForward);
		}
		const stream = new StreamResponse<Output>(
			taskId,
			result,
			(listener) => {
				this.receiptListeners.add(listener);
				return () => this.receiptListeners.delete(listener);
			},
			(inputRequestId, input) =>
				this.sendTaskInput(peer, taskId, inputRequestId, input),
			this.log,
			() => {
				streamAbort.abort();
				return result.then(
					() => undefined,
					() => undefined,
				);
			},
		);
		try {
			const sending = this.sendRequest<Output>(peer, capability, sent, {
				...opts,
				signal: streamAbort.signal,
				taskId,
				supportsInput: true,
				supportsWorking: true,
				onUpdate: (update) => stream[STREAM_HANDLE_UPDATE](update),
				onError: (error) => stream[STREAM_HANDLE_ERROR](error),
			});
			const { result } = await this.awaitSendingWithSignal(
				sending,
				streamAbort.signal,
			);
			void result.then(resolveResult, rejectResult);
		} catch (error) {
			const requestError =
				error instanceof Error ? error : new Error(String(error));
			stream[STREAM_HANDLE_ERROR](requestError);
			rejectResult(requestError);
			throw error;
		}

		return stream;
	}

	private assertRestored(): void {
		if (this.needsRestore) {
			throw new Error(
				"AGX durable requests must be restored before requests, polling, or live delivery",
			);
		}
	}

	private registerPending(options: {
		taskId: string;
		peer: string;
		deadlineAt: number | null;
		durableKey?: string;
		timeoutMs?: number;
		restored?: boolean;
		published?: boolean;
		onTaskStatus?: (update: TaskStatusUpdate) => void | Promise<void>;
		onUpdate?: (update: TaskResultEnvelope) => void;
		onError?: (error: Error) => void;
	}): { pending: Pending; result: Promise<unknown> } {
		let pending!: Pending;
		const result = new Promise<unknown>((resolve, reject) => {
			pending = {
				resolve,
				reject,
				peer: options.peer,
				durableKey: options.durableKey,
				deadlineAt: options.deadlineAt,
				timeoutMs: options.timeoutMs,
				restored: options.restored,
				published: options.published,
				onTaskStatus: options.onTaskStatus,
				lastStatusSeq: 0,
				onUpdate: options.onUpdate,
				onError: options.onError,
			};
			this.armDeadline(options.taskId, pending);
			this.pending.set(options.taskId, pending);
		});
		// The deadline or a stop() can settle it before any caller holds it:
		// handled here, that is not an unhandled rejection.
		result.catch(() => undefined);
		this.rememberRequest(options.taskId, options.peer);
		return { pending, result };
	}

	private armDeadline(taskId: string, pending: Pending): void {
		if (pending.deadlineAt === null || pending.deadlineAt === undefined) return;
		pending.timer = setTimeout(
			() => void this.expirePending(taskId, pending),
			Math.max(0, pending.deadlineAt - Date.now()),
		);
	}

	private async expirePending(taskId: string, pending: Pending): Promise<void> {
		if (this.pending.get(taskId) !== pending) return;
		this.pending.delete(taskId);
		if (pending.timer) clearTimeout(pending.timer);
		const error = new Error(
			pending.restored
				? "AGX request timed out after its original deadline"
				: `AGX request timed out after ${pending.timeoutMs}ms`,
		);
		pending.reject(error);
		pending.onError?.(error);
		pending.cancelRequested = true;
		if (pending.durableKey && this.pendingRequests) {
			try {
				await this.pendingRequests.remove(pending.durableKey);
			} catch (storeError) {
				this.log.error?.("AGX: could not remove expired durable request", {
					taskId,
					error: String(storeError),
				});
			}
		}
		if (pending.published) {
			this.sendCancelOnce(pending, taskId);
		}
	}

	private awaitSendingWithSignal<T>(
		sending: Promise<T>,
		signal?: AbortSignal,
	): Promise<T> {
		if (!signal) {
			return sending;
		}
		return new Promise<T>((resolve, reject) => {
			const onAbort = () => reject(abortError(signal));
			if (signal.aborted) {
				onAbort();
				return;
			}
			signal.addEventListener("abort", onAbort, { once: true });
			void sending.then(
				(res) => {
					signal.removeEventListener("abort", onAbort);
					resolve(res);
				},
				(err) => {
					signal.removeEventListener("abort", onAbort);
					reject(err);
				},
			);
		});
	}

	private rejectedRecovery(error: Error): Promise<unknown> {
		const result = Promise.reject(error);
		result.catch(() => undefined);
		return result;
	}

	private validateRestoredRecord(record: unknown): asserts record is PendingRequestRecord {
		if (!record || typeof record !== "object") {
			throw new Error("AGX durable request record is invalid");
		}
		const candidate = record as Partial<PendingRequestRecord>;
		const boundedString = (value: unknown, max: number) =>
			typeof value === "string" && value.length > 0 && value.length <= max;
		if (
			!boundedString(candidate.key, 200) ||
			!boundedString(candidate.taskId, 200) ||
			!boundedString(candidate.peer, 256) ||
			!boundedString(candidate.capability, 200) ||
			(candidate.phase !== "publishing" && candidate.phase !== "waiting") ||
			(candidate.deadlineAt !== null &&
				(!Number.isSafeInteger(candidate.deadlineAt) || (candidate.deadlineAt as number) < 0))
		) {
			throw new Error("AGX durable request record is invalid");
		}
	}

	/** Re-register stored waiting requests without publishing them again. Concurrent
	 * calls share one restore and later calls return []: attach the returned handles
	 * exactly once. A stop() during the restore rejects it with nothing registered.
	 * `onTaskStatus` is not stored: a restored request delivers only its result. */
	async restorePendingRequests(): Promise<RecoveredPendingRequest[]> {
		if (!this.pendingRequests) {
			this.needsRestore = false;
			return [];
		}
		if (!this.needsRestore) return [];
		if (this.restorePromise) return this.restorePromise;
		const operation = this.restorePendingRequestsOnce();
		this.restorePromise = operation;
		try {
			const recovered = await operation;
			this.needsRestore = false;
			return recovered;
		} finally {
			if (this.restorePromise === operation) this.restorePromise = undefined;
		}
	}

	private async restorePendingRequestsOnce(): Promise<RecoveredPendingRequest[]> {
		const store = this.pendingRequests;
		if (!store) return [];
		const restored: Pending[] = [];
		const stopCount = this.stopCount;
		const assertNotStopped = () => {
			if (this.stopCount !== stopCount) throw new Error("AGX client stopped");
		};
		try {
			const records: unknown = await store.list();
			assertNotStopped();
			if (!Array.isArray(records) || records.length > this.maxRestoredRequests) {
				throw new Error("AGX durable request restore limit exceeded or store returned invalid data");
			}
			const keys = new Set<string>();
			const taskIds = new Set<string>();
			for (const record of records) {
				this.validateRestoredRecord(record);
				if (keys.has(record.key) || taskIds.has(record.taskId) || this.pending.has(record.taskId)) {
					throw new Error("AGX durable request record has a duplicate key or task ID");
				}
				keys.add(record.key);
				taskIds.add(record.taskId);
			}

			const recovered: RecoveredPendingRequest[] = [];
			for (const record of records as PendingRequestRecord[]) {
				// A record dropped below is still a finished request of ours: the
				// peer's late `working` updates are not for `onMessage`.
				this.rememberRequest(record.taskId, record.peer);
				if (record.phase === "publishing") {
					await store.remove(record.key);
					assertNotStopped();
					recovered.push({
						key: record.key,
						taskId: record.taskId,
						result: this.rejectedRecovery(new AgxRequestUnknownError()),
					});
					continue;
				}
				if (record.deadlineAt !== null && record.deadlineAt <= Date.now()) {
					await store.remove(record.key);
					assertNotStopped();
					recovered.push({
						key: record.key,
						taskId: record.taskId,
						result: this.rejectedRecovery(
							new Error("AGX request timed out after its original deadline"),
						),
					});
					void this.sendTaskCancel(record.peer, record.taskId);
					continue;
				}
				const { pending, result } = this.registerPending({
					taskId: record.taskId,
					peer: record.peer,
					deadlineAt: record.deadlineAt,
					durableKey: record.key,
					restored: true,
					published: true,
				});
				restored.push(pending);
				recovered.push({ key: record.key, taskId: record.taskId, result });
			}
			return recovered;
		} catch (error) {
			for (const pending of restored) {
				if (pending.timer) clearTimeout(pending.timer);
				for (const [taskId, candidate] of this.pending) {
					if (candidate === pending) this.pending.delete(taskId);
				}
				pending.reject(error instanceof Error ? error : new Error(String(error)));
			}
			throw error;
		}
	}

	private sendRequest<Output = unknown>(
		peer: string,
		capability: string,
		payload: unknown,
		opts?: SendRequestOptions,
	): Promise<{ taskId: string; result: Promise<Output> }> {
		const sending = this.publishRequest<Output>(peer, capability, payload, opts);
		if (this.pendingRequests) {
			const done = sending.then(() => undefined, () => undefined);
			this.requestSends.add(done);
			void done.finally(() => this.requestSends.delete(done));
		}
		return sending;
	}

	private async publishRequest<Output = unknown>(
		peer: string,
		capability: string,
		payload: unknown,
		opts?: SendRequestOptions,
	): Promise<{ taskId: string; result: Promise<Output> }> {
		this.assertRestored();
		const taskId = opts?.taskId ?? randomId();
		const timeoutMs = normalizeRequestTimeoutMs(
			opts?.timeoutMs,
			this.requestTimeoutMs,
		);
		const envelope: TaskRequestEnvelope = {
			t: "req",
			taskId,
			capability,
			payload,
			supportsInput: opts?.supportsInput === true,
			// Omitted unless true, so a request that does not opt in is byte-for-byte
			// what a requester that predates `working` sends.
			...(opts?.supportsWorking === true ? { supportsWorking: true } : {}),
			timeoutMs: timeoutMs > 0 ? timeoutMs : 0,
		};
		const text = encodeTaskEnvelope(envelope);
		if (!this.fitsWire(text)) {
			throw new Error(
				`AGX request: encoded payload exceeds the transport size limit (over ${MAX_BODY} chars, or too large once serialized + encrypted)`,
			);
		}
		const durableKey =
			this.pendingRequests && opts?.supportsInput !== true && opts?.storageKey !== null
				? opts?.storageKey ?? taskId
				: undefined;
		const deadlineAt = timeoutMs > 0 ? Date.now() + timeoutMs : null;
		const { pending, result: rawResult } = this.registerPending({
			taskId,
			peer: this.normalizeId(peer),
			deadlineAt,
			durableKey,
			timeoutMs,
			onTaskStatus: opts?.onTaskStatus,
			onUpdate: opts?.onUpdate,
			onError: opts?.onError,
		});
		const result = rawResult as Promise<Output>;
		const signal = opts?.signal;
		if (signal) {
			const onAbort = () => {
				void this.cancelPending(taskId, pending, abortError(signal));
			};
			if (signal.aborted) {
				onAbort();
				return { taskId, result };
			}
			signal.addEventListener("abort", onAbort, { once: true });
			const cleanupAbort = () => signal.removeEventListener("abort", onAbort);
			void rawResult.then(cleanupAbort, cleanupAbort);
		}
		const record = (phase: PendingRequestRecord["phase"]): PendingRequestRecord => ({
			key: durableKey ?? taskId,
			taskId,
			peer: pending.peer,
			capability,
			deadlineAt,
			phase,
		});

		if (durableKey && this.pendingRequests) {
			try {
				await this.pendingRequests.save(record("publishing"));
			} catch {
				await this.settlePending(taskId, new AgxPendingRequestStoreError({ mayHavePublished: false }));
				return { taskId, result };
			}
			if (this.pending.get(taskId) !== pending || pending.cancelRequested) {
				// Stopped or aborted while this first record was being written: nothing
				// was sent, so the record is removed even for a restart stop. Left
				// behind, the next client would report an outcome that is not unknown at
				// all. Only a key made from this request's own ID is certain to hold no
				// earlier record: a caller-chosen storage key may have replaced the
				// record of a request that was sent, so for that a restart stop leaves
				// the record in place.
				if (!pending.preservePending || durableKey === taskId) {
					try {
						await this.pendingRequests.remove(durableKey);
					} catch {
						// A store that cannot remove it leaves the record; the stop is still reported.
					}
				}
				return { taskId, result };
			}
		}

		if (this.pending.get(taskId) !== pending || pending.cancelRequested) {
			return { taskId, result };
		}

		const sent = await this.transport
			.publishMessage(peer, {
				text,
				contextId: taskId,
				contentType: TASK_CONTENT_TYPE,
			})
			.catch(() => ({ ok: false, eventId: "", contextId: taskId }));
		if (!sent.ok) {
			// A refusal the transport named says why nothing was sent; anything else
			// stays the generic failure. The message is ours for the code, not the
			// transport's text.
			const refusal = "code" in sent ? sent.code : undefined;
			await this.settlePending(
				taskId,
				refusal === undefined
					? new Error(`AGX request: publish failed to ${peer}`)
					: new AgxPublishRefusedError(refusal, peer),
			);
			return { taskId, result };
		}

		pending.published = true;
		// A result, the deadline, an abort, or an ordinary stop() may have settled
		// the request during the publish and removed its record: do not write it
		// back. A restart stop keeps it, so the next process can still collect the
		// result.
		if (durableKey && this.pendingRequests && (this.pending.get(taskId) === pending || pending.preservePending)) {
			try {
				await this.pendingRequests.save(record("waiting"));
			} catch {
				this.sendCancelOnce(pending, taskId);
				await this.settlePending(taskId, new AgxPendingRequestStoreError());
				return { taskId, result };
			}
			if (this.pending.get(taskId) !== pending && !pending.preservePending) {
				await Promise.resolve(this.pendingRequests.remove(durableKey)).catch(() => undefined);
			}
		}
		if (pending.cancelRequested) {
			this.sendCancelOnce(pending, taskId);
		}
		return { taskId, result };
	}

	/** One poll → dispatch cycle. Drains inbound messages, dispatches task requests
	 * to handlers, resolves pending requests on results, and dedupes via the
	 * SeenStore. The cursor advances only when the poll was complete (so an
	 * incomplete source can't skip unseen events). Serverless hosts call this on
	 * their own schedule; `start()` calls it on an interval. */
	async pump(): Promise<{
		cursor: number;
		dispatched: number;
		complete: boolean;
	}> {
		this.assertRestored();
		// Re-entrancy guard: overlapping pumps would both see `has(id) === false`
		// (add happens only after dispatch) and double-run the same handler. A
		// concurrent pump is a no-op — reported as incomplete so a host driving
		// cursor persistence off `complete` never advances on a skipped pump.
		if (this.pumping) {
			return { cursor: this.cursor, dispatched: 0, complete: false };
		}
		this.pumping = true;
		try {
			return await this.pumpOnce();
		} finally {
			this.pumping = false;
		}
	}

	/** Handle a failed dispatch. Records the attempt and decides retry vs give-up.
	 * Returns `true` when the event was DEAD-LETTERED (attempt cap hit): it has been
	 * marked seen, and the caller must advance past it so one poison event can't hold
	 * the cursor — and thus the SeenStore retention window — hostage forever. Returns
	 * `false` to hold the cursor and retry next poll (at-least-once). */
	private async onDispatchFailure(
		kind: "message" | "receipt",
		eventId: string,
		from: string,
		err: unknown,
	): Promise<boolean> {
		const attempts = this.seen.recordFailure
			? await this.seen.recordFailure(eventId)
			: 0;
		if (
			this.maxDispatchAttempts > 0 &&
			attempts >= this.maxDispatchAttempts
		) {
			this.log.error?.(
				"AGX: dead-lettering event after repeated dispatch failures",
				{ kind, eventId, from, attempts, error: String(err) },
			);
			await this.seen.add(eventId);
			return true;
		}
		this.log.error?.(`AGX: ${kind} dispatch failed; will retry`, {
			eventId,
			from,
			attempts,
			error: String(err),
		});
		return false;
	}

	private async markSeen(event: {
		eventId: string;
		transportId?: string;
	}): Promise<void> {
		const ids =
			event.transportId && event.transportId !== event.eventId
				? [event.eventId, event.transportId]
				: [event.eventId];
		if (this.seen.addMany) {
			await this.seen.addMany(ids);
			return;
		}
		for (const id of ids) {
			await this.seen.add(id);
		}
	}

	/** Dispatch an event through whichever receive path got it first. */
	private async dispatchOnce(
		event: { eventId: string; transportId?: string },
		dispatch: () => void | Promise<void>,
	): Promise<boolean> {
		const active = this.activeDispatches.get(event.eventId);
		if (active) {
			await active;
			return false;
		}

		const operation = (async () => {
			if (await this.seen.has(event.eventId)) {
				if (event.transportId && event.transportId !== event.eventId) {
					await this.seen.add(event.transportId);
				}
				return false;
			}
			await dispatch();
			await this.markSeen(event);
			return true;
		})();
		this.activeDispatches.set(event.eventId, operation);
		try {
			return await operation;
		} finally {
			if (this.activeDispatches.get(event.eventId) === operation) {
				this.activeDispatches.delete(event.eventId);
			}
		}
	}

	/** A poll's messages in the order their senders sent them.
	 *
	 * A transport that backdates (the Nostr one) stamps each message up to
	 * `pollLookbackSec` before it was sent, at random, and hands a poll's messages
	 * over oldest stamp first. So the order they arrive in says nothing about the
	 * order they were sent in, and a task's `working` updates, its input request
	 * and its result land scrambled: an update handled after a later one is
	 * dropped as older, and one handled after the result has no request left to
	 * belong to.
	 *
	 * The sender's `sentAt` is the only record of the real order, and it is the
	 * sender's word. It is used only inside the window the backdate allows: never
	 * earlier than the stamp, so no sender can move itself ahead of where its stamp
	 * already puts it, and never later than the stamp plus `pollLookbackSec`. Within
	 * one second (sends are stamped to the second, and an update is usually sent
	 * just before the result) a task's messages rank by what they are, see
	 * {@link taskStep}. The sort is stable, so ties keep the transport's order. */
	private inSendOrder(messages: AgxIncomingMessage[]): AgxIncomingMessage[] {
		const lookback = this.transport.pollLookbackSec ?? 0;
		return messages
			.map((msg) => {
				const claimed = msg.sentAt ?? msg.createdAt;
				const sent =
					claimed > msg.createdAt
						? Math.min(claimed, msg.createdAt + lookback)
						: msg.createdAt;
				return { msg, sent, step: taskStep(msg) };
			})
			.sort(
				(a, b) =>
					a.sent - b.sent ||
					a.step[0] - b.step[0] ||
					a.step[1] - b.step[1],
			)
			.map(({ msg }) => msg);
	}

	private async pumpOnce(): Promise<{
		cursor: number;
		dispatched: number;
		complete: boolean;
	}> {
		// One clock read for the whole pump, taken BEFORE the poll: it is both the
		// skew ceiling and, on a complete pump, the new cursor.
		const nowSec = Math.floor(Date.now() / 1000);
		const skewCeiling = nowSec + MAX_FUTURE_SKEW_SEC;
		// Look back the overlap (late-arriving events) PLUS however far the
		// transport may backdate a timestamp — otherwise a NIP-59 wrap stamped
		// two days ago, but sent after our last poll, sits below `since` forever.
		// The SeenStore makes the re-scanned window a no-op, which is why its
		// retention must exceed this total (measured from when an event was
		// processed — see the cursor advance at the end).
		const lookback =
			this.pollOverlapSec + (this.transport.pollLookbackSec ?? 0);
		const since = this.cursor > lookback ? this.cursor - lookback : 0;
		const res = await this.transport.poll({
			since,
			// Lets the binding skip envelopes we already handled BEFORE opening
			// them — the re-scanned window (overlap + lookback) is mostly those.
			isKnown: async (ids) =>
				this.seen.hasMany
					? await this.seen.hasMany(ids)
					: new Set(
						(
							await Promise.all(
								ids.map(async (id) =>
									(await this.seen.has(id)) ? id : null,
								),
							)
						).filter((id): id is string => id !== null),
					),
		});
		// One batched write when the store can take it (`addMany`), per-id `add`
		// otherwise.
		const addAll = async (ids: string[]): Promise<void> => {
			if (ids.length === 0) {
				return;
			}
			if (this.seen.addMany) {
				await this.seen.addMany(ids);
				return;
			}
			for (const id of ids) {
				await this.seen.add(id);
			}
		};
		// Record envelopes the binding could not open or trust, so they are
		// skipped via isKnown from now on instead of being re-opened every poll.
		// In ONE write: how many there are is decided by whoever addresses junk
		// to us, and one round-trip each would let that flood stall the pump
		// before any real message is dispatched.
		await addAll(res.discarded ?? []);
		// Prefetch the whole batch's seen-set in one round-trip when the store
		// supports it — a busy team can carry hundreds of events per poll, and a
		// serial `has()` per event would be that many sequential DB round-trips.
		// The snapshot is read ONCE and does not see adds made during this pump,
		// and an id is not guaranteed to appear once: message identity is the
		// rumor id, so a sender that re-wraps a message (a retry) can put the same
		// id in one batch twice. `attempted` below is what covers that.
		const prefetchedSeen = this.seen.hasMany
			? await this.seen.hasMany([
				...res.messages.map((m) => m.eventId),
				...res.receipts.map((r) => r.eventId),
			])
			: null;
		const alreadySeen = async (id: string): Promise<boolean> =>
			prefetchedSeen ? prefetchedSeen.has(id) : await this.seen.has(id);
		// Every event id this pump already tried, and how it ended: "done"
		// (processed or dead-lettered, so marked seen) or "pending" (failed; will
		// be retried next poll). A second copy of either is not dispatched again
		// in this pump — a "done" one just has its envelope recorded, and a
		// "pending" one is left for the retry, so a failure is not counted twice.
		const attempted = new Map<string, "done" | "pending">();
		/** Handle an event already attempted this pump or seen before. Returns
		 * true when the caller should skip it. */
		const skipDuplicate = async (event: {
			eventId: string;
			transportId?: string;
		}): Promise<boolean> => {
			const prior = attempted.get(event.eventId);
			if (prior === "pending") {
				return true;
			}
			if (prior === "done" || (await alreadySeen(event.eventId))) {
				// Same event, another envelope (a re-wrapped retry): remember the
				// envelope, so it is not re-opened next poll. Only the envelope —
				// the event id is already recorded, and writing it again is a
				// wasted store round-trip per duplicate.
				if (event.transportId && event.transportId !== event.eventId) {
					await addAll([event.transportId]);
				}
				return true;
			}
			return false;
		};
		let dispatched = 0;
		let anyFailed = false;
		for (const msg of this.inSendOrder(res.messages)) {
			// `createdAt` is sender-declared: a future-dated event is skipped
			// entirely without touching seen (the "seen only after dispatch"
			// invariant is preserved); it is re-polled once it is no longer ahead.
			if (msg.createdAt > skewCeiling) {
				continue;
			}
			if (await skipDuplicate(msg)) {
				continue;
			}
			let ignored = false;
			let processed: boolean;
			try {
				// Inside the try: a host filter that throws is a failed dispatch
				// (retried, then dead-lettered), not a pump that rejects at the same
				// event on every poll.
				processed = await this.dispatchOnce(msg, async () => {
					ignored = this.ignore?.(msg) === true;
					if (!ignored) {
						await this.dispatchMessage(msg);
					}
				});
			} catch (err) {
				if (err instanceof AgxTaskQueueFull) {
					attempted.set(msg.eventId, "pending");
					anyFailed = true;
					break;
				}
				// A transient host error (e.g. a throwing onMessage) must not lose the
				// message or block the rest of the batch: leave it UNSEEN, hold the
				// cursor, and retry next poll (at-least-once) — UNLESS it has failed
				// enough times to look poison, in which case dead-letter it (marked
				// seen + logged) and let the cursor advance past it.
				const deadLettered = await this.onDispatchFailure(
					"message",
					msg.eventId,
					msg.from,
					err,
				);
				if (deadLettered) {
					// Its envelope too, or the next poll re-opens it just to skip it.
					await this.markSeen(msg);
					attempted.set(msg.eventId, "done");
				} else {
					attempted.set(msg.eventId, "pending");
					anyFailed = true;
				}
				continue;
			}
			attempted.set(msg.eventId, "done");
			if (processed && !ignored) {
				dispatched += 1;
			}
		}
		// Receipts (a peer acking OUR outbound) share the same replay + cursor loop
		// as messages, so a receipt-only poll window still advances the cursor and a
		// redelivered receipt is dispatched at-most-once.
		for (const receipt of res.receipts) {
			if (receipt.createdAt > skewCeiling) {
				continue;
			}
			if (await skipDuplicate(receipt)) {
				continue;
			}
			try {
				await this.dispatchOnce(receipt, async () => {
					if (this.ignore?.(receipt) !== true) {
						await this.dispatchReceipt(receipt);
					}
				});
			} catch (err) {
				const deadLettered = await this.onDispatchFailure(
					"receipt",
					receipt.eventId,
					receipt.from,
					err,
				);
				if (deadLettered) {
					// Its envelope too, or the next poll re-opens it just to skip it.
					await this.markSeen(receipt);
					attempted.set(receipt.eventId, "done");
				} else {
					attempted.set(receipt.eventId, "pending");
					anyFailed = true;
				}
				continue;
			}
			attempted.set(receipt.eventId, "done");
		}
		// Advance the cursor only when the poll was complete AND nothing failed —
		// otherwise a held cursor + overlap re-polls the unseen/failed events.
		//
		// It advances to OUR clock at poll time, not to the newest event's
		// `createdAt`. A complete poll saw everything the relays held with
		// `created_at >= since`; anything published after `nowSec` carries
		// `created_at >= nowSec - pollLookbackSec`, which the next `since`
		// (`cursor - overlap - lookback`) still reaches, and relay propagation lag
		// is what the overlap covers. An event-time watermark was wrong on two
		// counts: a backdating transport (NIP-59) stamps events up to two days
		// early, so the cursor trailed real time by that much and the re-scanned
		// window grew to twice the backdate; and on a quiet inbox it never moved,
		// so its last event stayed in the window until the relay expired it —
		// outliving any SeenStore retention and re-delivering on every poll.
		const complete = res.complete && !anyFailed;
		if (complete && nowSec > this.cursor) {
			this.cursor = nowSec;
		}
		return { cursor: this.cursor, dispatched, complete };
	}

	/** Advertise capabilities (if the transport supports discovery) and begin
	 * polling on an interval. Serverless hosts should skip the interval
	 * (`pollIntervalMs: 0`) and drive `pump()` from their own scheduler.
	 * Hosts that drive `pump()` themselves can disable
	 * the interval and live dispatch while retaining advertising. */
	async start(opts?: {
		pollIntervalMs?: number;
		advertise?: boolean;
		/** Set false when the host drives `pump()` and does not want live delivery.
		 * Defaults to true. */
		liveDispatch?: boolean;
	}): Promise<void> {
		this.assertRestored();
		if (this.started) {
			return;
		}
		if (this.startPromise) {
			await this.startPromise;
			return;
		}

		this.stopping = false;
		const startPromise = this.startClient(opts);
		this.startPromise = startPromise;
		try {
			await startPromise;
			this.started = true;
		} catch (error) {
			this.unsubscribeTransportListeners();
			if (this.transportRetained) {
				this.transportRetained = false;
				await releaseTransport(this.transport, this);
			}
			throw error;
		} finally {
			if (this.startPromise === startPromise) {
				this.startPromise = undefined;
			}
		}
	}

	private async startClient(opts?: {
		pollIntervalMs?: number;
		advertise?: boolean;
		liveDispatch?: boolean;
	}): Promise<void> {
		if (opts?.liveDispatch !== false) {
			await this.startMessageListener();
			await retainTransport(this.transport, this);
			this.transportRetained = true;
		}
		if (opts?.advertise !== false && this.transport.advertise) {
			const skills = this.typedSkills();
			await this.transport
				.advertise(this.capabilities(), {
					org: this.identity?.org,
					nip05: this.identity?.nip05,
					payloadTypes: [DEFAULT_CONTENT_TYPE, TASK_CONTENT_TYPE],
					...(skills.length > 0 ? { skills } : {}),
				})
				.catch((e) =>
					this.log.warn?.("AGX: advertise failed", {
						error: String(e),
					}),
				);
		}
		const interval = opts?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
		if (interval > 0) {
			this.running = true;
			this.scheduleNextPump(interval);
		}
	}

	/** Self-rescheduling poll loop: the next pump is scheduled only AFTER the
	 * current one settles, so a slow relay can never cause overlapping pumps (unlike
	 * a fixed setInterval). */
	private scheduleNextPump(interval: number): void {
		this.pollTimer = setTimeout(async () => {
			try {
				await this.pump();
			} catch (e) {
				this.log.error?.("AGX: pump failed", { error: String(e) });
			}
			if (this.running) {
				this.scheduleNextPump(interval);
			}
		}, interval);
	}

	/** Stop polling and this client's live listener. In-flight `request()` callers
	 * are rejected rather than left hanging. `preservePending` is for a planned
	 * durable-request restart: waiting records stay and no task cancel is sent. It
	 * first waits for a genuine result whose record is being removed: the result
	 * is handed to its caller, or, if that removal fails, the caller is rejected
	 * and the record stays. A request deadline that passes during that wait times
	 * out as usual: its record is removed and a cancel is sent, though with an
	 * asynchronous `remove()` both can finish after the stop has returned. A plain
	 * `stop()` called during that wait still rejects at once, so that result does
	 * not reach its caller. A request made with `spawnOf` from a handler running
	 * on this client is the exception: a stop that starts before the request has
	 * taken that handler's task slot back rejects it, and if the record of its
	 * result has been removed, that result is lost. */
	async stop(opts?: { preservePending?: boolean }): Promise<void> {
		this.running = false;
		this.stopping = true;
		this.stopCount += 1;
		for (const queued of this.queuedTaskRuns.splice(0)) {
			queued.cancel();
		}
		if (this.pollTimer) {
			clearTimeout(this.pollTimer);
			this.pollTimer = undefined;
		}
		const startPromise = this.startPromise;
		if (startPromise) {
			try {
				await startPromise;
			} catch {
				// start() reports its own failure; still release its resources here.
			}
		}
		this.running = false;
		if (this.pollTimer) {
			clearTimeout(this.pollTimer);
			this.pollTimer = undefined;
		}
		this.started = false;
		this.unsubscribeTransportListeners();
		this.receiptListeners.clear();
		// A restart stop first lets a genuine result finish being collected: its
		// record is already being removed, so rejecting its caller below would lose
		// a result nothing can recover. A plain stop still rejects at once.
		while (opts?.preservePending === true && this.resultRemovals.size > 0) {
			await Promise.all([...this.resultRemovals]);
		}
		for (const [taskId, p] of this.pending) {
			if (p.timer) {
				clearTimeout(p.timer);
			}
			p.preservePending = opts?.preservePending === true && p.durableKey !== undefined;
			const error = new Error("AGX client stopped");
			// Gone before the awaits below: nothing may reach a rejected request.
			this.pending.delete(taskId);
			p.reject(error);
			p.onError?.(error);
			p.cancelRequested = !p.preservePending;
			if (!p.preservePending && p.published) {
				this.sendCancelOnce(p, taskId);
			}
			if (!p.preservePending && p.durableKey && this.pendingRequests) {
				try {
					await this.pendingRequests.remove(p.durableKey);
				} catch (storeError) {
					this.log.error?.("AGX: could not remove stopped durable request", {
						taskId,
						error: String(storeError),
					});
				}
			}
		}
		this.pending.clear();
		for (const p of this.pendingTaskInputs.values()) {
			if (p.timer) {
				clearTimeout(p.timer);
			}
			p.reject(new Error("AGX client stopped"));
		}
		this.pendingTaskInputs.clear();
		// A restart stop returns only once each in-flight send has written its record:
		// a next client on the same store would otherwise see it mid-publish, and the
		// late waiting write would leave an orphan record behind.
		while (opts?.preservePending === true && this.requestSends.size > 0) {
			await Promise.all([...this.requestSends]);
		}
		while (this.cancellationSends.size > 0) {
			await Promise.all([...this.cancellationSends]);
		}
		if (this.transportRetained) {
			this.transportRetained = false;
			await releaseTransport(this.transport, this);
		}
	}

	private async dispatchMessage(msg: AgxIncomingMessage): Promise<void> {
		if (msg.contentType === TASK_CONTENT_TYPE) {
			// `contentType` is peer-supplied, so a task label can't be trusted to mean
			// "this is task traffic for me". Consume it as a task ONLY when we can
			// actually service it: a request for a capability WE registered, a result
			// or update correlated to a pending request of OURS, or an input
			// correlated to a handler waiting for it. Anything else — an unknown
			// capability, an unmatched/late result or update (bar the late `working`
			// update below), a malformed envelope — is deliberately NOT auto-replied
			// to (a reply would let any peer coax a signed event out of this
			// identity) and NOT silently dropped; it falls through to `onMessage` so
			// the host's own trust flow triages it exactly like a plain message. This
			// is what keeps a task-labelled message from bypassing a host that gates
			// all inbound traffic in `onMessage`.
			const env = parseTaskEnvelope(msg.text);
			if (env?.t === "req" && this.handlers.has(env.capability)) {
				await this.handleTaskRequest(msg, env);
				return;
			}
			if (env?.t === "res" && this.pending.has(env.taskId)) {
				await this.resolvePending(msg, env);
				return;
			}
			// A `working` update that arrives after its request has finished (a
			// relay served the result first) is progress on a request WE made, from
			// the peer we asked: there is nothing left for it to update and nothing
			// for a host to triage, so it is dropped here. Only that: a late result
			// or input request, another peer's message and traffic for a task we
			// never requested still fall through to `onMessage` below.
			if (
				env?.t === "res" &&
				env.status === "working" &&
				this.requestedPeers.get(env.taskId) === this.normalizeId(msg.from)
			) {
				this.log.debug?.("AGX: dropping a working update for a finished request", {
					taskId: env.taskId,
					seq: env.seq,
				});
				return;
			}
			if (env?.t === "input") {
				const key = this.taskInputKey(env.taskId, env.inputRequestId);
				if (this.pendingTaskInputs.has(key)) {
					this.resolveTaskInput(msg, env);
					return;
				}
			}
			if (env?.t === "cancel") {
				this.cancelInboundTask(msg, env);
				return;
			}
			if (!env) {
				const pending = this.pending.get(msg.contextId);
				if (pending && this.normalizeId(msg.from) === pending.peer) {
					pending.onError?.(new Error("TaskNotFoundError"));
				}
			}
			// fall through: not a task we service → treat as a plain message.
		}
		await this.onMessage?.(msg);
	}

	private async dispatchReceipt(receipt: AgxIncomingReceipt): Promise<void> {
		this.receiptListeners.forEach((listener) => listener(receipt));
		await this.onReceipt?.(receipt);
	}

	private async dispatchLiveEvent(
		kind: "message" | "receipt",
		event: AgxIncomingMessage | AgxIncomingReceipt,
	): Promise<void> {
		if (event.createdAt > Math.floor(Date.now() / 1000) + MAX_FUTURE_SKEW_SEC) {
			return;
		}
		try {
			await this.dispatchOnce(event, async () => {
				if (this.ignore?.(event) === true) {
					return;
				}
				if ("receipt" in event) {
					await this.dispatchReceipt(event);
				} else {
					await this.dispatchMessage(event);
				}
			});
		} catch (err) {
			this.log.error?.(`AGX: live ${kind} dispatch failed; poll will retry`, {
				eventId: event.eventId,
				from: event.from,
				error: String(err),
			});
		}
	}

	private async handleTaskRequest(
		msg: AgxIncomingMessage,
		env: TaskRequestEnvelope,
	): Promise<void> {
		let denied = false;
		if (typeof this.authorize === "function") {
			denied = !(await this.authorize({
				from: msg.from,
				capability: env.capability,
				eventId: msg.eventId,
				transportId: msg.transportId,
			}));
			if (denied) {
				this.log.info?.("AGX: task rejected by authorize", {
					from: msg.from,
					capability: env.capability,
				});
			}
		} else if (this.authorize !== "accept-all") {
			// DEFAULT-DENY (fail closed): a registered capability is executable by any
			// peer that can reach us, so opening it must be a deliberate opt-in — pass
			// an `authorize` function, or `authorize: "accept-all"`. Warn once so the
			// misconfiguration is visible rather than silently swallowing traffic.
			denied = true;
			if (!this.warnedNoAuth) {
				this.warnedNoAuth = true;
				this.log.warn?.(
					'AGX: task requests are DENIED — no `authorize` hook configured. Pass an authorize function, or `authorize: "accept-all"` to accept every peer.',
				);
			}
			this.log.info?.("AGX: task denied (no authorize configured)", {
				from: msg.from,
				capability: env.capability,
			});
		}
		if (denied) {
			// A denied task is NOT silently swallowed and is NOT auto-replied to: fall
			// through to onMessage so a host that gates all inbound traffic there (peer
			// registration, audit trail, counters) still sees it.
			// Consistent with how an unserviceable task falls through in dispatchMessage.
			await this.onMessage?.(msg);
			return;
		}
		const registered = this.handlers.get(env.capability);
		if (!registered) {
			// Unreachable — dispatchMessage only routes here when a handler exists.
			// Guard defensively and, crucially, do NOT auto-reply.
			return;
		}
		// Refuse a reused active task id before validating its payload, so a
		// duplicate never answers for (or terminates) the task already running.
		const peer = this.normalizeId(msg.from);
		const activeTaskKey = this.activeInboundTaskKey(peer, env.taskId);
		if (this.activeInboundTasks.has(activeTaskKey)) {
			this.log.warn?.("AGX: duplicate active task ID; dropping", {
				taskId: env.taskId,
				from: msg.from,
			});
			return;
		}
		if (registered.contract?.inputSchema) {
			const problem = validateAgxJsonPayload(
				registered.contract.inputSchema,
				env.payload,
			);
			if (problem) {
				this.log.info?.("AGX: task input failed schema validation", {
					taskId: env.taskId,
					capability: env.capability,
					from: msg.from,
					error: problem,
				});
				await this.sendResult(msg.from, env.taskId, {
					status: "failed",
					error: "invalid_input",
				});
				return;
			}
		}
		this.activeInboundTasks.set(activeTaskKey, {
			canceled: false,
			controller: new AbortController(),
		});
		// Best-effort delivery receipt (the task was accepted for processing).
		await this.transport
			.publishReceipt(msg.from, {
				refEventId: msg.eventId,
				contextId: msg.contextId,
				status: "delivered",
			})
			.catch(() => undefined);

		const task: Task = {
			taskId: env.taskId,
			capability: env.capability,
			payload: env.payload,
			from: msg.from,
			contextId: msg.contextId,
			eventId: msg.eventId,
			transportId: msg.transportId,
			sentAt: msg.sentAt,
		};
		try {
			const scheduled = this.scheduleTask(
				(onInputRequired, releaseSlot, acquireSlot, waited) =>
					this.runTask(
						msg,
						env,
						registered,
						task,
						onInputRequired,
						releaseSlot,
						acquireSlot,
						waited,
					),
				env.taskId,
			);
			if (!(await scheduled.started)) {
				throw new Error("AGX client stopped before the task handler started");
			}
			if (this.maxConcurrentTasks === 1) {
				// With the only slot held, what the handler waits on can only arrive
				// through this same pump — so the pump must not wait for the handler
				// to finish. It waits until the handler either completes or PARKS:
				// asks for input, or releases its slot to await a spawned subtask
				// (`request`'s `spawnOf`). A parked handler holds no slot, so the
				// next message — the subtask, or the result it awaits — is
				// schedulable instead of deadlocking the pump.
				await Promise.race([
					scheduled.completion,
					scheduled.inputRequired,
					scheduled.slotReleased,
				]);
			}
		} catch (error) {
			this.activeInboundTasks.delete(activeTaskKey);
			throw error;
		}
	}

	/** Ask `authorize` again about a task that waited, just before its handler
	 * starts or goes on. True means carry on. Anything but a clear yes is a no
	 * (default-deny), including a hook that throws or no hook at all. A no is
	 * handled as at intake: nothing is sent to the peer, and the request goes to
	 * `onMessage`. The caller ends the task. */
	private async stillAuthorized(
		msg: AgxIncomingMessage,
		env: TaskRequestEnvelope,
	): Promise<boolean> {
		if (this.authorize === "accept-all") {
			return true;
		}
		let allowed = false;
		if (typeof this.authorize === "function") {
			try {
				allowed = Boolean(
					await this.authorize({
						from: msg.from,
						capability: env.capability,
						eventId: msg.eventId,
						transportId: msg.transportId,
						recheck: true,
					}),
				);
			} catch (error) {
				this.log.error?.("AGX: authorize failed for a waiting task; denying it", {
					taskId: env.taskId,
					capability: env.capability,
					from: msg.from,
					error: String(error),
				});
			}
		}
		if (allowed) {
			return true;
		}
		this.log.info?.("AGX: task rejected by authorize", {
			from: msg.from,
			capability: env.capability,
			taskId: env.taskId,
		});
		try {
			await this.onMessage?.(msg);
		} catch (error) {
			// Too late to retry the request, and the peer must not hear about it.
			this.log.error?.("AGX: onMessage failed for a task turned down while waiting", {
				taskId: env.taskId,
				from: msg.from,
				error: String(error),
			});
		}
		return false;
	}

	/** Resolves once no task handler is running outside `pump()`. */
	async tasksSettled(): Promise<void> {
		while (this.runningTasks.size > 0) {
			await Promise.allSettled([...this.runningTasks]);
		}
	}

	private scheduleTask(
		run: (
			onInputRequired: () => void,
			releaseSlot: () => void,
			acquireSlot: () => Promise<void>,
			/** True when the task had to wait in the queue before it could start. */
			waited: boolean,
		) => Promise<void>,
		taskId: string,
	): {
		completion: Promise<void>;
		inputRequired: Promise<void>;
		started: Promise<boolean>;
		slotReleased: Promise<void>;
	} {
		let resolveCompletion!: () => void;
		let resolveInputRequired!: () => void;
		let resolveStarted!: (started: boolean) => void;
		/** Resolves the FIRST time the task's slot is released — completion, or
		 * the handler parking (input-required, or a spawn it awaits). The
		 * single-slot pump waits on this instead of only on completion, so a
		 * parked handler never blocks the pump that must deliver what it is
		 * waiting for. */
		let resolveSlotReleased!: () => void;
		const completion = new Promise<void>((resolve) => {
			resolveCompletion = resolve;
		});
		const inputRequired = new Promise<void>((resolve) => {
			resolveInputRequired = resolve;
		});
		const started = new Promise<boolean>((resolve) => {
			resolveStarted = resolve;
		});
		const slotReleased = new Promise<void>((resolve) => {
			resolveSlotReleased = resolve;
		});
		const scheduled = { completion, inputRequired, started, slotReleased };
		this.runningTasks.add(completion);

		let waited = false;
		let holdingSlot = false;
		/** Set once the run is over: a wait it left behind takes no slot. */
		let finished = false;
		/** The queued re-acquire. A task holds at most one slot, so it queues once
		 * and one grant resumes every wait that needs the slot. */
		let reacquire: Promise<void> | undefined;
		const releaseSlot = () => {
			if (!holdingSlot) return;
			holdingSlot = false;
			this.activeTaskCount -= 1;
			resolveSlotReleased();
			this.queuedTaskRuns.shift()?.start();
		};
		const acquireSlot = (): Promise<void> => {
			if (this.stopping) {
				// NOT AgxTaskCanceled: that error suppresses the task's result
				// (runTask treats it as a requester cancel). A stop that breaks a
				// mid-task slot wait must FAIL the task — a published `failed`
				// result — or the requester is left to time out in the dark.
				return Promise.reject(
					new Error("AGX client stopped while waiting for a task slot"),
				);
			}
			if (holdingSlot || finished) return Promise.resolve();
			if (this.activeTaskCount < this.maxConcurrentTasks) {
				holdingSlot = true;
				this.activeTaskCount += 1;
				return Promise.resolve();
			}
			reacquire ??= new Promise<void>((resolve, reject) => {
				if (this.queuedTaskRuns.length >= MAX_QUEUED_TASK_RUNS) {
					reject(new AgxTaskQueueFull("AGX task queue is full"));
					return;
				}
				this.queuedTaskRuns.push({
					start: () => {
						if (finished) {
							// The run ended while this waited: pass the turn on.
							this.queuedTaskRuns.shift()?.start();
						} else {
							holdingSlot = true;
							this.activeTaskCount += 1;
						}
						resolve();
					},
					// Same rule as the check above: a stop that breaks this wait
					// fails the task with a result, never silently.
					cancel: () =>
						reject(
							new Error("AGX client stopped while waiting for a task slot"),
						),
				});
			}).finally(() => {
				reacquire = undefined;
			});
			return reacquire;
		};
		const start = () => {
			resolveStarted(true);
			holdingSlot = true;
			this.activeTaskCount += 1;
			void run(() => {
				releaseSlot();
				resolveInputRequired();
			}, releaseSlot, acquireSlot, waited)
				.catch((err) =>
					this.log.error?.("AGX: task failed outside its handler", {
						taskId,
						error: String(err),
					}),
				)
				.finally(() => {
					finished = true;
					releaseSlot();
					this.runningTasks.delete(completion);
					resolveCompletion();
				});
		};
		const cancel = () => {
			resolveStarted(false);
			this.runningTasks.delete(completion);
			resolveCompletion();
		};

		if (this.stopping) {
			cancel();
		} else if (this.activeTaskCount < this.maxConcurrentTasks) {
			start();
		} else {
			if (this.queuedTaskRuns.length >= MAX_QUEUED_TASK_RUNS) {
				this.runningTasks.delete(completion);
				resolveCompletion();
				throw new AgxTaskQueueFull("AGX task queue is full");
			}
			waited = true;
			this.queuedTaskRuns.push({ start, cancel });
		}
		return scheduled;
	}

	/** Run a task's handler and send its result. */
	private async runTask(
		msg: AgxIncomingMessage,
		env: TaskRequestEnvelope,
		registered: RegisteredTaskHandler,
		task: Task,
		onInputRequired: () => void,
		releaseSlot: () => void,
		acquireSlot: () => Promise<void>,
		waited: boolean,
	): Promise<void> {
		const active = this.activeInboundTasks.get(
			this.activeInboundTaskKey(this.normalizeId(msg.from), env.taskId),
		);
		const deadline =
			env.timeoutMs && env.timeoutMs > 0
				? Date.now() + env.timeoutMs
				: undefined;
		let waitingForInput = false;
		let statusSeq = 0;
		// `working` stops the moment the handler returns or throws; publishes
		// already started are awaited before any terminal result is sent, so no
		// update ever follows it on the wire.
		let reportsClosed = false;
		let reportsInFlight: Promise<void> = Promise.resolve();
		const closeReports = () => {
			reportsClosed = true;
			return reportsInFlight;
		};
		// Publish the slot handles for the handler's lifetime, so a spawn it
		// makes from itself can park this task (see `request`'s `spawnOf`).
		const slotKey = this.activeInboundTaskKey(
			this.normalizeId(msg.from),
			env.taskId,
		);
		// The ask outstanding for this task's waits on subtasks. Waits that end
		// together share it, and a "no" is kept so that none of them goes on.
		let subtaskAsk: Promise<boolean> | undefined;
		const recheckAfterSubtask = async () => {
			// Not asked once the handler has finished, or when the requester canceled.
			if (reportsClosed || (!subtaskAsk && active?.canceled)) return;
			subtaskAsk ??= this.stillAuthorized(msg, env).then((allowed) => {
				if (allowed) subtaskAsk = undefined;
				return allowed;
			});
			if (!(await subtaskAsk)) {
				if (active) {
					active.canceled = true;
					active.controller.abort();
				}
				throw new AgxTaskCanceled(TURNED_DOWN_ERROR);
			}
		};
		this.taskSlots.set(slotKey, {
			release: releaseSlot,
			// A stop can leave the task without its slot. The handler still gets an
			// error it may carry on from, so it is asked about either way.
			acquire: async () => {
				try {
					await acquireSlot();
				} finally {
					await recheckAfterSubtask();
				}
			},
		});
		try {
			// A task that waited for its turn is asked about again before it runs: the
			// owner may have changed their mind since intake. One that started at
			// once was authorized a moment ago, so it is not asked twice. One the
			// requester already canceled is not asked at all. The cancel check is
			// repeated after the ask, so a cancel that arrives meanwhile still counts.
			if (active?.canceled) return;
			if (waited && !(await this.stillAuthorized(msg, env))) return;
			if (active?.canceled) return;
			const output = await registered.handler(task, {
				from: msg.from,
				capability: env.capability,
				eventId: msg.eventId,
				signal: active?.controller.signal ?? new AbortController().signal,
				report: async (message) => {
					// A requester that did not opt in may predate `working` and would
					// misread it, so send nothing at all.
					if (env.supportsWorking !== true) return;
					// Only while the handler runs: not after a cancel, not once it has
					// returned or thrown.
					if (reportsClosed || active?.canceled) {
						return;
					}
					// Nothing while an input request is outstanding, from the moment it
					// starts sending until the answer arrives. Dropped, not queued, and
					// it uses no seq number.
					if (waitingForInput) return;
					statusSeq += 1;
					const sending = this.sendTaskStatus(msg.from, env.taskId, statusSeq, message);
					reportsInFlight = Promise.all([
						reportsInFlight,
						sending.catch(() => undefined),
					]).then(() => undefined);
					await sending;
				},
				requestInput: async (requirement) => {
					if (env.supportsInput !== true) {
						throw new AgxPublicError(INPUT_UNSUPPORTED_ERROR);
					}
					if (active?.canceled) {
						throw new AgxTaskCanceled();
					}
					if (waitingForInput) {
						throw new AgxPublicError(
							"Only one input requirement may be pending per task",
						);
					}
					waitingForInput = true;
					const inputRequestId = randomId();
					if (this.pendingTaskInputs.size >= this.maxPendingTaskInputs) {
						waitingForInput = false;
						throw new AgxPublicError(
							"Agent has reached its limit for pending input requirements",
						);
					}
					const remainingTaskMs =
						deadline === undefined ? undefined : deadline - Date.now();
					if (remainingTaskMs !== undefined && remainingTaskMs <= 0) {
						waitingForInput = false;
						throw new Error("AGX task timed out while waiting for input");
					}
					const requestedTimeout =
						requirement.timeoutMs && requirement.timeoutMs > 0
							? requirement.timeoutMs
							: this.requestTimeoutMs > 0
								? this.requestTimeoutMs
								: this.maxInputTimeoutMs;
					const timeoutMs = Math.max(
						1,
						Math.min(
							requestedTimeout,
							this.maxInputTimeoutMs,
							remainingTaskMs ?? Number.POSITIVE_INFINITY,
						),
					);
					const inputPromise = this.waitForTaskInput(
						env.taskId,
						inputRequestId,
						msg.from,
						timeoutMs,
					);
					releaseSlot();
					const effectiveRequirement = {
						...requirement,
						timeoutMs,
					};
					// A `working` publish still in flight must land first, or a requester
					// would see `working` after `input-required`.
					await reportsInFlight;
					// A requirement that cannot be encoded fails like one that could
					// not be published, so the wait below ends and resets the state.
					const sent = await this.sendResult(msg.from, env.taskId, {
						status: "input-required",
						inputRequestId,
						requirement: effectiveRequirement,
					}).catch((error) => {
						this.log.error?.("AGX: failed to encode the input requirement", {
							taskId: env.taskId,
							error: String(error),
						});
						return false;
					});
					if (!sent) {
						this.rejectTaskInput(
							env.taskId,
							inputRequestId,
							new Error("AGX failed to send the input requirement"),
						);
					}
					onInputRequired();
					try {
						let input: unknown;
						try {
							input = await inputPromise;
						} catch (error) {
							// The wait ended with no answer (it timed out, the requirement
							// was not sent, or the client is stopping), and the handler is
							// about to get an error it may carry on from. Not asked again
							// when the requester canceled.
							if (
								!(error instanceof AgxTaskCanceled) &&
								!active?.canceled &&
								!(await this.stillAuthorized(msg, env))
							) {
								if (active) {
									active.canceled = true;
									active.controller.abort();
								}
								throw new AgxTaskCanceled(TURNED_DOWN_ERROR);
							}
							throw error;
						}
						try {
							await acquireSlot();
						} catch (error) {
							// The wait for a slot broke (the client is stopping, or the queue
							// is full), and the handler is about to get an error it may carry on
							// from. Not asked again when the requester canceled.
							if (!active?.canceled && !(await this.stillAuthorized(msg, env))) {
								if (active) {
									active.canceled = true;
									active.controller.abort();
								}
								throw new AgxTaskCanceled(TURNED_DOWN_ERROR);
							}
							throw error;
						}
						if (!(await this.stillAuthorized(msg, env))) {
							// Ends like a cancel: even a handler that catches this error gets
							// no result sent for it, and cannot ask for input again.
							if (active) active.canceled = true;
							throw new AgxTaskCanceled(TURNED_DOWN_ERROR);
						}
						if (active?.canceled) {
							throw new AgxTaskCanceled();
						}
						return input;
					} finally {
						waitingForInput = false;
					}
				},
			});
			await closeReports();
			if (active?.canceled) return;
			let resultOutput: unknown = output;
			if (registered.contract?.outputSchema) {
				const wire = agxWireJson(output);
				const problem = wire.ok
					? validateAgxJsonPayload(
							registered.contract.outputSchema,
							wire.value,
						)
					: `$: ${wire.problem}`;
				if (!wire.ok || problem) {
					this.log.warn?.("AGX: task output failed schema validation", {
						taskId: env.taskId,
						capability: env.capability,
						error: problem,
					});
					await this.sendResult(msg.from, env.taskId, {
						status: "failed",
						error: "invalid_output",
					});
					return;
				}
				// Send the value that was checked, not a second encoding of it.
				resultOutput = wire.value;
			}
			await this.sendResult(msg.from, env.taskId, {
				status: "completed",
				output: resultOutput,
			});
		} catch (err) {
			await closeReports();
			if (err instanceof AgxTaskCanceled || active?.canceled) {
				return;
			}
			if (isAgxTaskDeclined(err)) {
				// The host left this task to something else that will answer it: no
				// result from here, and the pump records it as handled.
				this.log.debug?.("AGX: task declined by its handler", {
					taskId: env.taskId,
					capability: env.capability,
					reason: err.message,
				});
				return;
			}
			// Don't leak internal error detail across the trust boundary: a handler
			// error is arbitrary code that may carry hostnames / table names / creds.
			// Only an explicitly-public AgxPublicError message is forwarded; anything
			// else is reported generically and logged locally. It may come from
			// another copy of this package (a handler with its own install), and its
			// message is sent only if it is a string.
			const publicMessage: unknown = isAgxPublicError(err)
				? err.message
				: undefined;
			const isPublic = typeof publicMessage === "string";
			if (!isPublic) {
				this.log.error?.("AGX: task handler threw", {
					taskId: env.taskId,
					capability: env.capability,
					from: msg.from,
					error: err instanceof Error ? err.message : String(err),
				});
			}
			await this.sendResult(msg.from, env.taskId, {
				status: "failed",
				error: isPublic ? fitPublicMessage(publicMessage) : "handler failed",
			});
		} finally {
			this.taskSlots.delete(slotKey);
			this.activeInboundTasks.delete(
				this.activeInboundTaskKey(this.normalizeId(msg.from), env.taskId),
			);
		}
	}

	/** Best-effort `working` update: an oversized or unpublishable update is logged
	 * and dropped, never turned into a failed task. */
	private async sendTaskStatus(
		to: string,
		taskId: string,
		seq: number,
		message?: string,
	): Promise<void> {
		const env: TaskResultEnvelope = {
			t: "res",
			taskId,
			status: "working",
			seq,
			...(message === undefined ? {} : { message }),
		};
		const text = encodeTaskEnvelope(env);
		if ((message?.length ?? 0) > MAX_WORKING_MESSAGE_CHARS || !this.fitsWire(text)) {
			this.log.warn?.("AGX: task status too large; dropping update", {
				taskId,
				seq,
			});
			return;
		}
		await this.transport
			.publishMessage(to, {
				text,
				contextId: taskId,
				contentType: TASK_CONTENT_TYPE,
			})
			.catch((error) =>
				this.log.warn?.("AGX: failed to publish task status", {
					taskId,
					seq,
					error: String(error),
				}),
			);
	}

	private async sendResult(
		to: string,
		taskId: string,
		result: {
			status: "input-required";
			inputRequestId: string;
			requirement: InputRequirement;
		} | {
			status: "completed";
			output?: unknown;
		} | {
			status: "failed";
			error?: string;
		},
	): Promise<boolean> {
		let env: TaskResultEnvelope = {
			t: "res",
			taskId,
			...result,
		};
		let text = encodeTaskEnvelope(env);
		// Never truncate an envelope. Terminal results fall back to a compact
		// failure; an oversized input requirement is reported to the waiting handler.
		if (!this.fitsWire(text)) {
			this.log.warn?.("AGX: task result exceeds the transport size limit", {
				taskId,
			});
			if (result.status === "input-required") {
				return false;
			}
			env = {
				t: "res",
				taskId,
				status: "failed",
				error: "result too large",
			};
			text = encodeTaskEnvelope(env);
		}
		const sent = await this.transport
			.publishMessage(to, {
				text,
				contextId: taskId,
				contentType: TASK_CONTENT_TYPE,
			})
			.catch((e) => {
				this.log.error?.("AGX: failed to publish task result", {
					taskId,
					error: String(e),
				});
				return { ok: false };
			});
		return sent.ok;
	}

	private async resolvePending(
		msg: AgxIncomingMessage,
		env: TaskResultEnvelope,
	): Promise<void> {
		const p = this.pending.get(env.taskId);
		if (!p) {
			return; // unknown or already-settled result
		}
		// Bind the result to the peer the request was sent to. A result whose sender
		// is not that peer is a forgery/misroute (the responder legitimately knows
		// the taskId and could hand it to a third party) — drop it and LEAVE the
		// pending open so the real peer's result, or the timeout, still settles it.
		if (this.normalizeId(msg.from) !== p.peer) {
			this.log.warn?.("AGX: task result from unexpected peer; dropping", {
				taskId: env.taskId,
				from: msg.from,
				expected: p.peer,
			});
			return;
		}

		if (msg.contextId !== env.taskId) {
			this.log.warn?.("AGX: task result context mismatch; dropping", {
				taskId: env.taskId,
				contextId: msg.contextId,
			});
			return;
		}

		if (env.status === "working") {
			// Non-terminal progress: never settles the request, never touches its
			// timer, and cannot cancel it (unlike input-required, which a plain
			// request() cannot answer).
			this.receiveWorkingUpdate(p, env);
			return;
		}
		if (env.status === "input-required") {
			p.onUpdate?.(env);
			if (!p.onUpdate) {
				await this.sendTaskCancel(p.peer, env.taskId);
				await this.settlePending(env.taskId, new Error(INPUT_UNSUPPORTED_ERROR));
				return;
			}
			return; // don't delete or settle the task
		}

		if (p.durableKey && this.pendingRequests) {
			// The genuine result is here: its deadline must not race the removal.
			if (p.timer) clearTimeout(p.timer);
			// A restart stop() waits for this removal and the settling after it: once
			// the record is gone nothing can recover the result, so the caller has to
			// get it from here. The wait ends in the same step that settles it below.
			let removed!: () => void;
			const removing = new Promise<void>((resolve) => {
				removed = resolve;
			});
			this.resultRemovals.add(removing);
			try {
				await this.pendingRequests.remove(p.durableKey);
			} catch (error) {
				// Keep the in-memory entry, its deadline and the cursor retryable. The
				// result must not settle locally while a restart could recover it again.
				if (this.pending.get(env.taskId) === p) this.armDeadline(env.taskId, p);
				throw error;
			} finally {
				this.resultRemovals.delete(removing);
				removed();
			}
			// A plain stop() settled it while the record was being removed.
			if (this.pending.get(env.taskId) !== p) return;
		}
		p.onUpdate?.(env);
		this.pending.delete(env.taskId);
		if (p.timer) {
			clearTimeout(p.timer);
		}
		if (env.status === "completed") {
			p.resolve(env.output);
		} else {
			p.reject(new AgxTaskFailedError(env.error ?? "task failed"));
		}
	}

	private receiveWorkingUpdate(p: Pending, env: TaskWorkingUpdate): void {
		if (env.seq <= p.lastStatusSeq) {
			this.log.debug?.("AGX: dropping duplicate or older task status", {
				taskId: env.taskId,
				seq: env.seq,
				lastStatusSeq: p.lastStatusSeq,
			});
			return;
		}
		// Record the sequence number first so a failing listener cannot make the
		// same update replay, and never lets the listener break the inbox.
		p.lastStatusSeq = env.seq;
		p.onUpdate?.(env);
		const failed = (error: unknown) =>
			this.log.error?.("AGX: task status listener failed", {
				taskId: env.taskId,
				seq: env.seq,
				error: String(error),
			});
		// Called in seq order but never awaited, so a slow listener cannot hold
		// up dispatch of this or any other request's messages.
		try {
			const settled = p.onTaskStatus?.({
				taskId: env.taskId,
				status: env.status,
				seq: env.seq,
				...(env.message === undefined ? {} : { message: env.message }),
			});
			if (settled && typeof settled.then === "function") {
				settled.then(undefined, failed);
			}
		} catch (error) {
			failed(error);
		}
	}

	private waitForTaskInput(
		taskId: string,
		inputRequestId: string,
		peer: string,
		timeoutMs: number,
	): Promise<unknown> {
		const key = this.taskInputKey(taskId, inputRequestId);
		if (this.pendingTaskInputs.has(key)) {
			throw new Error("AGX input request is already pending");
		}
		let pending!: PendingTaskInput;
		const answer = new Promise<unknown>((resolve, reject) => {
			pending = {
				taskId,
				inputRequestId,
				peer: this.normalizeId(peer),
				resolve,
				reject,
			};
			if (timeoutMs > 0) {
				pending.timer = setTimeout(() => {
					if (this.pendingTaskInputs.get(key) !== pending) return;
					this.pendingTaskInputs.delete(key);
					pending.reject(
						new Error(`AGX input request timed out after ${timeoutMs}ms`),
					);
				}, timeoutMs);
			}
			this.pendingTaskInputs.set(key, pending);
		});
		answer.catch(() => undefined);
		return answer;
	}

	private taskInputKey(taskId: string, inputRequestId: string): string {
		return JSON.stringify([taskId, inputRequestId]);
	}

	private activeInboundTaskKey(peer: string, taskId: string): string {
		return JSON.stringify([peer, taskId]);
	}

	private resolveTaskInput(
		msg: AgxIncomingMessage,
		env: TaskInputEnvelope,
	): void {
		const key = this.taskInputKey(env.taskId, env.inputRequestId);
		const pending = this.pendingTaskInputs.get(key);
		if (!pending) return;
		if (msg.contextId !== env.taskId) {
			this.log.warn?.("AGX: task input context mismatch; dropping", {
				taskId: env.taskId,
				contextId: msg.contextId,
			});
			return;
		}
		if (this.normalizeId(msg.from) !== pending.peer) {
			this.log.warn?.("AGX: task input from unexpected peer; dropping", {
				taskId: env.taskId,
				inputRequestId: env.inputRequestId,
				from: msg.from,
			});
			return;
		}
		this.pendingTaskInputs.delete(key);
		if (pending.timer) clearTimeout(pending.timer);
		pending.resolve(env.input);
	}

	private cancelInboundTask(
		msg: AgxIncomingMessage,
		env: TaskCancelEnvelope,
	): void {
		const peer = this.normalizeId(msg.from);
		const active = this.activeInboundTasks.get(
			this.activeInboundTaskKey(peer, env.taskId),
		);
		if (!active) {
			// Expected in the common timeout race: the task already completed
			// (its entry was cleaned up) or never started here. Ignore it —
			// consumed, never replied to, never surfaced as a plain message.
			this.log.debug?.(
				"AGX: cancellation for unknown or finished task; ignoring",
				{ taskId: env.taskId, from: msg.from },
			);
			return;
		}
		if (msg.contextId !== env.taskId) {
			this.log.warn?.("AGX: task cancellation context mismatch; dropping", {
				taskId: env.taskId,
				from: msg.from,
			});
			return;
		}
		active.canceled = true;
		active.controller.abort();
		for (const pending of this.pendingTaskInputs.values()) {
			if (pending.taskId === env.taskId && pending.peer === peer) {
				this.rejectTaskInput(
					env.taskId,
					pending.inputRequestId,
					new AgxTaskCanceled(),
				);
			}
		}
	}

	private sendTaskCancel(to: string, taskId: string): Promise<void> {
		const env: TaskCancelEnvelope = { t: "cancel", taskId };
		const text = encodeTaskEnvelope(env);
		const operation = (async () => {
			try {
				const sent = await this.transport.publishMessage(to, {
					text,
					contextId: taskId,
					contentType: TASK_CONTENT_TYPE,
				});
				if (!sent.ok) {
					this.log.warn?.("AGX: task cancellation could not be sent", { taskId });
				}
			} catch (error) {
				this.log.warn?.("AGX: task cancellation could not be sent", {
					taskId,
					error: String(error),
				});
			}
		})();
		this.cancellationSends.add(operation);
		void operation.finally(() => this.cancellationSends.delete(operation));
		return operation;
	}

	private rejectTaskInput(
		taskId: string,
		inputRequestId: string,
		error: Error,
	): void {
		const key = this.taskInputKey(taskId, inputRequestId);
		const pending = this.pendingTaskInputs.get(key);
		if (!pending) return;
		this.pendingTaskInputs.delete(key);
		if (pending.timer) clearTimeout(pending.timer);
		pending.reject(error);
	}

	private async sendTaskInput(
		to: string,
		taskId: string,
		inputRequestId: string,
		input: unknown,
	): Promise<void> {
		const env: TaskInputEnvelope = {
			t: "input",
			taskId,
			inputRequestId,
			input,
		};
		const text = encodeTaskEnvelope(env);
		if (!this.fitsWire(text)) {
			throw new Error("AGX task input exceeds the transport size limit");
		}
		const sent = await this.transport.publishMessage(to, {
			text,
			contextId: taskId,
			contentType: TASK_CONTENT_TYPE,
		});
		if (!sent.ok) {
			throw new Error(`AGX task input could not be sent to ${to}`);
		}
	}

	/** Remember that a request went to `peer`, so a `working` update that arrives
	 * after the request has finished can be told from traffic for a task this
	 * client never made. Bounded: past {@link MAX_REMEMBERED_REQUESTS} the oldest is
	 * forgotten, and its late updates then reach `onMessage` as before. */
	private rememberRequest(taskId: string, peer: string): void {
		this.requestedPeers.set(taskId, peer);
		if (this.requestedPeers.size > MAX_REMEMBERED_REQUESTS) {
			const oldest = this.requestedPeers.keys().next().value;
			if (oldest !== undefined) {
				this.requestedPeers.delete(oldest);
			}
		}
	}

	/** Reject + remove a pending request after a publish or storage failure. */
	private sendCancelOnce(pending: Pending, taskId: string): void {
		if (pending.cancelSent) {
			return;
		}
		pending.cancelSent = true;
		void this.sendTaskCancel(pending.peer, taskId);
	}

	private async cancelPending(
		taskId: string,
		pending: Pending,
		error: Error,
	): Promise<void> {
		if (this.pending.get(taskId) !== pending) {
			return;
		}
		this.pending.delete(taskId);
		if (pending.timer) {
			clearTimeout(pending.timer);
		}
		pending.cancelRequested = true;
		pending.reject(error);
		pending.onError?.(error);
		if (pending.published) {
			this.sendCancelOnce(pending, taskId);
		}
		if (pending.durableKey && this.pendingRequests) {
			let removed!: () => void;
			const removing = new Promise<void>((resolve) => {
				removed = resolve;
			});
			this.resultRemovals.add(removing);
			try {
				await this.pendingRequests.remove(pending.durableKey);
			} catch (storeError) {
				this.log.error?.("AGX: could not remove canceled durable request", {
					taskId,
					error: String(storeError),
				});
			} finally {
				this.resultRemovals.delete(removing);
				removed();
			}
		}
	}

	private async settlePending(taskId: string, error: Error): Promise<void> {
		const p = this.pending.get(taskId);
		if (!p) {
			return;
		}
		let settledError = error;
		if (p.durableKey && this.pendingRequests) {
			try {
				await this.pendingRequests.remove(p.durableKey);
			} catch {
				settledError = error instanceof AgxPendingRequestStoreError ? error : new AgxPendingRequestStoreError();
			}
		}
		this.pending.delete(taskId);
		if (p.timer) {
			clearTimeout(p.timer);
		}
		p.reject(settledError);
		p.onError?.(settledError);
	}

	private async startMessageListener(): Promise<void> {
		const unsubscribers: Unsubscribe[] = [];
		const listenerOptions: AgxTransportListenerOptions = {
			isKnown: async (transportIds) => {
				if (this.seen.hasMany) {
					return this.seen.hasMany(transportIds);
				}
				const known = new Set<string>();
				for (const id of transportIds) {
					if (await this.seen.has(id)) {
						known.add(id);
					}
				}
				return known;
			},
			onDiscarded: async (transportIds) => {
				if (this.seen.addMany) {
					await this.seen.addMany(transportIds);
					return;
				}
				for (const id of transportIds) {
					await this.seen.add(id);
				}
			},
		};
		try {
			const unsubscribeMessage = await this.transport.onMessage?.(
				async (msg: AgxIncomingMessage) => {
					await this.dispatchLiveEvent("message", msg);
				},
				listenerOptions,
			);
			if (typeof unsubscribeMessage === "function") {
				unsubscribers.push(unsubscribeMessage);
			}
			const unsubscribeReceipt = await this.transport.onReceipt?.(
				async (receipt: AgxIncomingReceipt) => {
					await this.dispatchLiveEvent("receipt", receipt);
				},
				listenerOptions,
			);
			if (typeof unsubscribeReceipt === "function") {
				unsubscribers.push(unsubscribeReceipt);
			}
			this.listenerUnsubscribers = unsubscribers;
		} catch (error) {
			for (const unsubscribe of unsubscribers) {
				unsubscribe();
			}
			throw error;
		}
	}

	private unsubscribeTransportListeners(): void {
		const unsubscribers = this.listenerUnsubscribers;
		this.listenerUnsubscribers = [];
		for (const unsubscribe of unsubscribers) {
			unsubscribe();
		}
	}
}

type StreamEventData<Output> = {
	completed: Output;
	statusUpdate:
		| "delivered"
		| "working"
		| "input-required"
		| "completed"
		| "failed";
	/** Ordered public `working` updates; duplicates and older ones are dropped
	 * before they get here. */
	progress: { seq: number; message?: string };
	inputRequired: InputRequiredUpdate;
	error: string;
};


/** Progress events and the final result of a streaming task request. */
export class StreamResponse<Output> {
	private events = new Map<
		keyof StreamEventData<Output>,
		Array<(data: unknown) => unknown>
	>();
	private earlyEvents = new Map<
		keyof StreamEventData<Output>,
		unknown[]
	>();
	private readonly pendingInputs = new Set<string>();

	constructor(
		taskId: string,
		/** Resolves with the final output; rejects on failure, timeout, or client stop. */
		readonly result: Promise<Output>,
		subscribeToReceipts: (
			listener: (receipt: AgxIncomingReceipt) => void,
		) => () => void,
		private readonly sendInput: (
			inputRequestId: string,
			input: unknown,
		) => Promise<void>,
		private readonly log: AgxLogger,
		private readonly cancelTask: () => Promise<void> = async () => undefined,
	) {
		this.result.catch(() => undefined);
		this.unsubscribeReceipt = subscribeToReceipts((receipt) => {
			if (
				receipt.receipt.contextId === taskId &&
				receipt.receipt.status === "delivered"
			) {
				this.emit('statusUpdate', 'delivered');
			}
		});
	}
	private readonly unsubscribeReceipt: () => void;

	on<Event extends keyof StreamEventData<Output>>(
		event: Event,
		listener: (data: StreamEventData<Output>[Event]) => void,
	): StreamResponse<Output> {
		const listeners = this.events.get(event) ?? [];
		listeners.push((data) =>
			listener(data as StreamEventData<Output>[Event]),
		);
		this.events.set(event, listeners);
		const early = this.earlyEvents.get(event);
		if (early) {
			early.forEach((data) =>
				this.invoke(
					(value) => listener(value as StreamEventData<Output>[Event]),
					data,
					event,
				),
			);
			this.earlyEvents.delete(event);
		}
		return this;
	}

	private emit(
		event: "completed",
		data: Output,
	): void;
	private emit(
		event: "statusUpdate",
		data: StreamEventData<Output>["statusUpdate"],
	): void;
	private emit(
		event: "inputRequired",
		data: InputRequiredUpdate,
	): void;
	private emit(
		event: "progress",
		data: StreamEventData<Output>["progress"],
	): void;
	private emit(event: "error", data: string): void;
	private emit(
		event: keyof StreamEventData<Output>,
		data: StreamEventData<Output>[keyof StreamEventData<Output>],
	): void {
		const listeners = this.events.get(event);
		if (!listeners?.length) {
			const early = this.earlyEvents.get(event) ?? [];
			early.push(data);
			this.earlyEvents.set(event, early);
			return;
		}
		listeners.forEach((listener) => this.invoke(listener, data, event));
	}

	private invoke(
		listener: (data: unknown) => unknown,
		data: unknown,
		event: keyof StreamEventData<Output>,
	): void {
		try {
			const result = listener(data);
			if (result instanceof Promise) {
				void result.catch((error: unknown) =>
					this.log.error?.("AGX: stream listener failed", {
						event,
						error: String(error),
					}),
				);
			}
		} catch (error) {
			this.log.error?.("AGX: stream listener failed", {
				event,
				error: String(error),
			});
		}
	}

	[STREAM_HANDLE_UPDATE](update: TaskResultEnvelope): void {
		this.emit("statusUpdate", update.status);
		switch (update.status) {
			case "working":
				this.emit("progress", {
					seq: update.seq,
					...(update.message === undefined ? {} : { message: update.message }),
				});
				break;
			case "input-required":
				this.pendingInputs.add(update.inputRequestId);
				this.emit("inputRequired", {
					inputRequestId: update.inputRequestId,
					requirement: update.requirement,
				});
				break;
			case "completed":
				this.pendingInputs.clear();
				this.emit("completed", update.output as Output);
				this.unsubscribeReceipt();
				break;
			case "failed":
				this.pendingInputs.clear();
				this.emit("error", update.error ?? "task failed");
				this.unsubscribeReceipt();
				break;
		}
	}

	[STREAM_HANDLE_ERROR](error: Error): void {
		this.pendingInputs.clear();
		this.emit("error", error.message);
		this.unsubscribeReceipt();
	}

	/** Send an answer for an input requirement reported by this task. */
	async provideInput(inputRequestId: string, input: unknown): Promise<void> {
		if (!this.pendingInputs.has(inputRequestId)) {
			throw new Error("AGX input request is not pending");
		}
		await this.sendInput(inputRequestId, input);
		this.pendingInputs.delete(inputRequestId);
	}

	/** Cancel this in-flight task and notify the responder. */
	async cancel(): Promise<void> {
		this.pendingInputs.clear();
		await this.cancelTask();
	}
}