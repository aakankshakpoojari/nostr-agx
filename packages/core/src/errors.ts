import type { AgxPublishRefusalCode } from "./transport";

/*
 * Marks that let the client recognise AgxPublicError and AgxTaskDeclined made by
 * another copy of this package. `Symbol.for` keys are shared by the whole
 * runtime, so every copy gets the same symbol. The mark sits on the class
 * prototype, not on each instance: copying an error's own properties onto
 * another object (`Object.assign`, `{...err}`) does not copy it, and subclasses
 * inherit it.
 */
const PUBLIC_ERROR_MARK = Symbol.for("@nostr-agx/core:AgxPublicError");
const TASK_DECLINED_MARK = Symbol.for("@nostr-agx/core:AgxTaskDeclined");

function mark(cls: { prototype: object }, key: symbol): void {
	Object.defineProperty(cls.prototype, key, { value: true });
}

function hasMark(value: unknown, key: symbol): boolean {
	return (
		typeof value === "object" &&
		value !== null &&
		(value as Record<symbol, unknown>)[key] === true
	);
}

/**
 * A task-handler error whose message is SAFE to send across the trust boundary to
 * the requesting peer. By default a thrown handler error is reported to the peer
 * as a generic "handler failed" (and the real message logged locally), so an
 * internal error — a driver/ORM/HTTP failure carrying hostnames, table names, or
 * connection strings — never leaks to another org. Throw `AgxPublicError` when you
 * intend the message to be part of the protocol contract (e.g. "invoice not
 * found", "amount exceeds limit").
 *
 *   agx.handle("invoice.review", (t) => {
 *     if (!found) throw new AgxPublicError("invoice not found");
 *     ...
 *   });
 */
export class AgxPublicError extends Error {
	static {
		mark(this, PUBLIC_ERROR_MARK);
	}
	constructor(message: string) {
		super(message);
		this.name = "AgxPublicError";
	}
}

/**
 * Whether `value` is an {@link AgxPublicError}, from this copy of
 * `@nostr-agx/core` or another one. A handler loaded from its own install
 * (`agx serve --handler x.mjs`) imports a different copy of the class than the
 * client that runs it, and `instanceof` does not match across copies. Only the
 * class, or code that sets this registry key on purpose, carries the mark, so
 * an error merely NAMED "AgxPublicError" is not one.
 */
export function isAgxPublicError(value: unknown): value is AgxPublicError {
	return value instanceof AgxPublicError || hasMark(value, PUBLIC_ERROR_MARK);
}

/**
 * How a request's result promise rejects when the peer reports the task
 * failed. The message is the peer's own text (or "task failed"), so it is
 * untrusted: classify by this type, never by matching the message, which a
 * peer could word like one of this client's local errors.
 */
export class AgxTaskFailedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "AgxTaskFailedError";
	}
}

/**
 * How `request` / `streamRequest` with `validate: true` reject when the
 * payload fails the input schema on the peer's Agent Card. Local only: it is
 * thrown before anything is sent. A peer that refuses the input itself
 * answers `invalid_input`, which still arrives as {@link AgxTaskFailedError}.
 */
export class AgxInvalidInputError extends Error {
	constructor(public readonly problem: string) {
		super(`AGX request: invalid_input: ${problem}`);
		this.name = "AgxInvalidInputError";
	}
}

/**
 * How `request` rejects when the transport declined to publish and named the
 * reason in `code` (see {@link AgxPublishRefusalCode}). Local only: nothing was
 * sent. The message is our own fixed text for the code, never text the
 * transport or the peer supplied. A code this build has no text for (a newer
 * transport's) gets one generic sentence; the code itself stays on `code` and
 * is not repeated in the message.
 */
export class AgxPublishRefusedError extends Error {
	constructor(
		public readonly code: AgxPublishRefusalCode,
		peer: string,
	) {
		super(publishRefusedMessage(code, peer));
		this.name = "AgxPublishRefusedError";
	}
}

function publishRefusedMessage(
	code: AgxPublishRefusalCode,
	peer: string,
): string {
	switch (code) {
		case "no_common_encryption":
			return `AGX request: no common encryption scheme with ${peer}: its Agent Card lists none that this agent can send. Nothing was sent.`;
		default:
			return `AGX request: publish refused to ${peer}. Nothing was sent.`;
	}
}

/**
 * Thrown by a task handler to leave a task unanswered: no result goes back, not
 * even a failure, and the task is recorded as handled so this client does not
 * run it again. For a host that runs the same identity in more than one place
 * and finds, once the handler has started, that the task is another
 * instance's to answer. The requester hears nothing from THIS client, so
 * decline only a task something else will answer.
 */
export class AgxTaskDeclined extends Error {
	static {
		mark(this, TASK_DECLINED_MARK);
	}
	constructor(reason = "task declined") {
		super(reason);
		this.name = "AgxTaskDeclined";
	}
}

/**
 * Whether `value` is an {@link AgxTaskDeclined}, from this copy of
 * `@nostr-agx/core` or another one (see {@link isAgxPublicError}).
 */
export function isAgxTaskDeclined(value: unknown): value is AgxTaskDeclined {
	return value instanceof AgxTaskDeclined || hasMark(value, TASK_DECLINED_MARK);
}

/**
 * A message body over {@link MAX_BODY} characters, thrown by
 * `buildExchangePayload` rather than silently shortening it.
 *
 * This is a BACKSTOP, not the intended failure path. Every caller that can
 * produce a user-facing result checks the length first and reports it cleanly —
 * `AgxClient.fitsWire`, `NostrTransport.publishMessage`, `egress.ts`. Reaching
 * this throw means one of them was bypassed, which is exactly when a loud
 * failure beats a body delivered with its tail missing.
 */
export class AgxBodyTooLongError extends Error {
	constructor(public readonly chars: number) {
		super(
			`AGX message body is too long (${chars} characters). Callers must check the limit and report it; reaching this means the body would otherwise have been truncated silently.`,
		);
		this.name = "AgxBodyTooLongError";
	}
}

/**
 * `evidence` that does not fit the wire schema (too many records or fields, a
 * value too long, a time that is not ISO 8601), thrown by
 * `buildExchangePayload`. A receiver would drop such evidence whole, so it is
 * refused at the sender instead of shipping a claim nobody can read.
 *
 * Like {@link AgxBodyTooLongError}, a BACKSTOP: `NostrTransport.publishMessage`
 * checks with `exchangeEvidenceProblem` first and returns `ok: false`.
 */
export class AgxEvidenceInvalidError extends Error {
	constructor(public readonly problem: string) {
		super(`AGX message evidence is invalid: ${problem}`);
		this.name = "AgxEvidenceInvalidError";
	}
}
