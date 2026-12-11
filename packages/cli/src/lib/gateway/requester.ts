import {
	AgxClient,
	AgxPendingRequestStoreError,
	type AgxLogger,
	type AgxTransport,
	type PendingRequestStore,
	type RecoveredPendingRequest,
	type SeenStore,
	type TaskStatusUpdate,
} from "@nostr-agx/core";
import { MAX_WRAP_BACKDATE_SEC } from "@nostr-agx/nostr";
import { MAX_BACKGROUND_TASKS_IN_FLIGHT, MAX_TASK_OPERATIONS_IN_FLIGHT } from "./idempotency.js";
import { MAX_TASK_TIMEOUT_SEC } from "./operations.js";

/** How often the inbox is polled for results while requests are waiting. */
const RESULT_POLL_MS = 1_000;
/** Oldest saved requester cursor worth restoring on startup: tasks cannot
 * outlive `MAX_TASK_TIMEOUT_SEC` (1h), so a small margin covers clock skew. */
const MAX_RESTORE_CURSOR_AGE_SEC = MAX_TASK_TIMEOUT_SEC + 120;

function nowSec(): number {
	return Math.floor(Date.now() / 1000);
}

export interface RequesterCursorStore {
	load(): number;
	save(cursor: number): void;
}

export interface RequesterSeenStore extends SeenStore {
	holdFor?(cursor: number): void;
	flush?(): void;
}

export interface RequesterOptions {
	seen?: RequesterSeenStore;
	cursorStore?: RequesterCursorStore;
}

/**
 * The client the gateway sends task requests through.
 *
 * A second client on the same identity, apart from the one that serves the
 * inbox, because that one waits for a webhook while it runs a task: a workflow
 * answering a task that itself requests another agent's task through this
 * gateway would otherwise wait on a result that inbox cannot read until the
 * workflow returns. Stored operations use durable correlation with a dedicated
 * durable requester cursor and replay store so results arriving while the
 * gateway was down can be recovered on restart.
 */
export class Requester {
	private waiting = 0;
	private polling = false;
	private client: AgxClient;
	private cursor: number;
	private lastPolledSec = nowSec();
	private stopped = false;

	constructor(
		private readonly transport: AgxTransport,
		private readonly logger?: AgxLogger,
		private readonly pendingRequests?: PendingRequestStore,
		private readonly maxRestoredRequests = MAX_TASK_OPERATIONS_IN_FLIGHT + MAX_BACKGROUND_TASKS_IN_FLIGHT,
		private readonly options: RequesterOptions = {},
	) {
		const saved = this.options.cursorStore?.load() ?? 0;
		const floor = nowSec() - MAX_RESTORE_CURSOR_AGE_SEC;
		this.cursor = saved > 0 ? Math.max(saved, floor) : 0;
		this.lastPolledSec = this.cursor > 0 ? this.cursor : nowSec();
		this.client = this.newClient();
	}

	private newClient(): AgxClient {
		return new AgxClient({
			transport: this.transport,
			seen: this.options.seen,
			logger: this.logger,
			startCursor: this.cursor > 0 ? this.cursor : nowSec(),
			pendingRequests: this.pendingRequests,
			maxRestoredRequests: this.maxRestoredRequests,
		});
	}

	async restore(): Promise<RecoveredPendingRequest[]> {
		const recovered = await this.client.restorePendingRequests();
		if (recovered.length > 0) {
			this.waiting += recovered.length;
			for (const handle of recovered) {
				void handle.result.catch(() => undefined).finally(() => {
					this.waiting -= 1;
				});
			}
			this.poll();
		} else if (this.cursor > 0) {
			// Nothing pending to recover: start fresh from now instead of
			// re-scanning history since the previous run.
			this.cursor = nowSec();
			this.options.seen?.holdFor?.(this.cursor);
			this.persistCursor(true);
			this.client = this.newClient();
			this.lastPolledSec = this.cursor;
		}
		return recovered;
	}

	/** Send a task and wait for its result; rejects as `AgxClient.request` does,
	 * or when `signal` aborts (the API client went away), which stops polling
	 * for it. `storageKey` is the existing local task-operation ID. */
	async request(
		peer: string,
		capability: string,
		payload: unknown,
		timeoutMs: number,
		signal?: AbortSignal,
		storageKey?: string,
		onTaskStatus?: (update: TaskStatusUpdate) => void | Promise<void>,
	): Promise<unknown> {
		if (this.waiting === 0 && nowSec() - this.lastPolledSec > MAX_WRAP_BACKDATE_SEC) {
			this.cursor = nowSec();
			this.options.seen?.holdFor?.(this.cursor);
			this.persistCursor(true);
			this.client = this.newClient();
			this.lastPolledSec = nowSec();
		}
		try {
			if ((await this.client.restorePendingRequests()).length > 0) {
				throw new Error("AGX gateway recovered requests must be attached before new work");
			}
		} catch (error) {
			// A local store problem, not the remote agent's failure, and nothing was
			// sent yet: report it by type so its text stays in the gateway's log.
			this.logger?.error?.("AGX gateway: stored requests could not be restored before new work", {
				error: error instanceof Error ? error.message : String(error),
			});
			throw new AgxPendingRequestStoreError({ mayHavePublished: false });
		}
		const result = this.client.request(peer, capability, payload, {
			timeoutMs,
			storageKey: this.pendingRequests ? (storageKey ?? null) : undefined,
			onTaskStatus,
		});
		// Settled by its timeout even when nobody waits for it any more.
		result.catch(() => undefined);
		this.waiting += 1;
		this.poll();
		let onAbort: (() => void) | undefined;
		const aborted = new Promise<never>((_, reject) => {
			onAbort = () => reject(new Error("AGX request abandoned: the caller went away"));
			if (signal?.aborted) {
				onAbort();
			}
			signal?.addEventListener("abort", onAbort, { once: true });
		});
		aborted.catch(() => undefined);
		try {
			return await Promise.race([result, aborted]);
		} finally {
			this.waiting -= 1;
			if (onAbort) {
				signal?.removeEventListener("abort", onAbort);
			}
		}
	}

	async stop(): Promise<void> {
		this.stopped = true;
		await this.client.stop({ preservePending: true });
		this.persistCursor(true);
	}

	private persistCursor(saveCursor: boolean): void {
		try {
			this.options.seen?.flush?.();
			if (saveCursor && this.cursor > 0) {
				this.options.cursorStore?.save(this.cursor);
			}
		} catch (error) {
			this.logger?.warn?.("AGX gateway: requester state could not be saved", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	private poll(): void {
		if (this.polling) {
			return;
		}
		this.polling = true;
		void (async () => {
			try {
				while (this.waiting > 0 && !this.stopped) {
					await new Promise((resolve) => setTimeout(resolve, RESULT_POLL_MS));
					const res = await this.client.pump().catch((error: unknown) => {
						this.logger?.warn?.("AGX gateway: result poll failed; retrying", {
							error: error instanceof Error ? error.message : String(error),
						});
						return null;
					});
					if (res?.complete) {
						this.cursor = res.cursor;
						this.options.seen?.holdFor?.(this.cursor);
					}
					if (res) {
						this.persistCursor(Boolean(res.complete));
					}
					this.lastPolledSec = nowSec();
				}
			} finally {
				this.polling = false;
			}
		})();
	}
}
