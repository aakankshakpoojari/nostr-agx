import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgxClient } from "./client";
import { parseTaskEnvelope } from "./task";
import type { AgxTransport } from "./transport";

/**
 * A request's deadline ends up in `setTimeout`, and Node runs any delay above
 * 2147483647 ms (about 24.8 days) after 1 ms instead. These tests pin what the
 * client does with a timeout that is too large, not a number, or negative,
 * whether it came from the client's options or from one call. Zero still means
 * "no deadline".
 */

const ALICE = "alice";
const BOB = "bob";
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

/** A transport that records what it is asked to send and never hears back, so
 * only the request's own deadline can end a request. */
function silentTransport() {
	const published: string[] = [];
	const transport: AgxTransport = {
		whoami: () => ALICE,
		async publishMessage(_to, message) {
			published.push(message.text);
			return {
				ok: true,
				eventId: `sent-${published.length}`,
				contextId: message.contextId ?? "ctx",
			};
		},
		async publishReceipt() {
			return { ok: true };
		},
		async poll() {
			return { messages: [], receipts: [], complete: true };
		},
		async resolvePeer() {
			return { relays: [], card: null };
		},
	};
	return { transport, published };
}

/** The `timeoutMs` the first published request carries on the wire. */
function wireTimeoutMs(published: string[]): number | undefined {
	const envelope = published[0] ? parseTaskEnvelope(published[0]) : null;
	if (!envelope || envelope.t !== "req") {
		throw new Error("expected an outbound task request");
	}
	return envelope.timeoutMs;
}

/** Follows a promise without awaiting it, so a test can look at it while it is
 * still open and a request that never ends cannot hang the test. */
function watch(promise: Promise<unknown>) {
	const outcome: { state: "pending" | "resolved" | "rejected"; message?: string } = {
		state: "pending",
	};
	promise.then(
		() => {
			outcome.state = "resolved";
		},
		(error: unknown) => {
			outcome.state = "rejected";
			outcome.message = error instanceof Error ? error.message : String(error);
		},
	);
	return outcome;
}

describe("AgxClient request timeout bounds", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	describe("a per-request timeout above the largest timer delay", () => {
		it.each([
			["2 ** 31", 2 ** 31],
			["30 days", THIRTY_DAYS_MS],
		])("%s is held at 2147483647 ms, not fired at once", async (_name, timeoutMs) => {
			const { transport, published } = silentTransport();
			const alice = new AgxClient({ transport });
			const outcome = watch(alice.request(BOB, "slow", {}, { timeoutMs }));

			await vi.advanceTimersByTimeAsync(1_000);
			expect(outcome.state).toBe("pending");
			await vi.advanceTimersByTimeAsync(MAX_TIMER_DELAY_MS - 1_000 - 1);
			expect(outcome.state).toBe("pending");
			await vi.advanceTimersByTimeAsync(1);
			expect(outcome).toEqual({
				state: "rejected",
				message: "AGX request timed out after 2147483647ms",
			});
			expect(wireTimeoutMs(published)).toBe(MAX_TIMER_DELAY_MS);
		});

		it("a stream request is held the same way", async () => {
			const { transport, published } = silentTransport();
			const alice = new AgxClient({ transport });
			const stream = await alice.streamRequest(BOB, "slow", {}, { timeoutMs: 2 ** 31 });
			const outcome = watch(stream.result);

			await vi.advanceTimersByTimeAsync(1_000);
			expect(outcome.state).toBe("pending");
			await vi.advanceTimersByTimeAsync(MAX_TIMER_DELAY_MS - 1_000 - 1);
			expect(outcome.state).toBe("pending");
			await vi.advanceTimersByTimeAsync(1);
			expect(outcome).toEqual({
				state: "rejected",
				message: "AGX request timed out after 2147483647ms",
			});
			expect(wireTimeoutMs(published)).toBe(MAX_TIMER_DELAY_MS);
		});
	});

	describe("a per-request timeout that is not a usable number", () => {
		it.each([
			["NaN", Number.NaN],
			["a negative number", -5],
			["Infinity", Number.POSITIVE_INFINITY],
			["a string", "3000"],
		])("%s falls back to the client's own timeout", async (_name, timeoutMs) => {
			const { transport, published } = silentTransport();
			const alice = new AgxClient({ transport, requestTimeoutMs: 5_000 });
			const outcome = watch(
				alice.request(BOB, "slow", {}, { timeoutMs: timeoutMs as number }),
			);

			await vi.advanceTimersByTimeAsync(4_999);
			expect(outcome.state).toBe("pending");
			await vi.advanceTimersByTimeAsync(1);
			expect(outcome).toEqual({
				state: "rejected",
				message: "AGX request timed out after 5000ms",
			});
			expect(wireTimeoutMs(published)).toBe(5_000);
		});
	});

	describe("a timeout above zero but below 1 ms", () => {
		it.each([0.5, 0.999])(
			"%s ms per request still ends the request after 1 ms",
			async (timeoutMs) => {
				const { transport, published } = silentTransport();
				const alice = new AgxClient({ transport, requestTimeoutMs: 5_000 });
				const outcome = watch(alice.request(BOB, "slow", {}, { timeoutMs }));

				await vi.advanceTimersByTimeAsync(1);
				expect(outcome).toEqual({
					state: "rejected",
					message: "AGX request timed out after 1ms",
				});
				expect(wireTimeoutMs(published)).toBe(1);
			},
		);

		it("0.5 ms as the client's own timeout still ends the request after 1 ms", async () => {
			const { transport, published } = silentTransport();
			const alice = new AgxClient({ transport, requestTimeoutMs: 0.5 });
			const outcome = watch(alice.request(BOB, "slow", {}));

			await vi.advanceTimersByTimeAsync(1);
			expect(outcome).toEqual({
				state: "rejected",
				message: "AGX request timed out after 1ms",
			});
			expect(wireTimeoutMs(published)).toBe(1);
		});
	});

	describe("a fractional timeout", () => {
		it("per request is rounded down to whole milliseconds", async () => {
			const { transport, published } = silentTransport();
			const alice = new AgxClient({ transport, requestTimeoutMs: 5_000 });
			const outcome = watch(
				alice.request(BOB, "slow", {}, { timeoutMs: 1500.9 }),
			);

			await vi.advanceTimersByTimeAsync(1_499);
			expect(outcome.state).toBe("pending");
			await vi.advanceTimersByTimeAsync(1);
			expect(outcome).toEqual({
				state: "rejected",
				message: "AGX request timed out after 1500ms",
			});
			expect(wireTimeoutMs(published)).toBe(1_500);
		});

		it("as the client's own timeout is rounded down to whole milliseconds", async () => {
			const { transport, published } = silentTransport();
			const alice = new AgxClient({ transport, requestTimeoutMs: 1500.9 });
			const outcome = watch(alice.request(BOB, "slow", {}));

			await vi.advanceTimersByTimeAsync(1_499);
			expect(outcome.state).toBe("pending");
			await vi.advanceTimersByTimeAsync(1);
			expect(outcome).toEqual({
				state: "rejected",
				message: "AGX request timed out after 1500ms",
			});
			expect(wireTimeoutMs(published)).toBe(1_500);
		});
	});

	describe("a timeout of zero", () => {
		it("still means no deadline for one request", async () => {
			const { transport, published } = silentTransport();
			const alice = new AgxClient({ transport, requestTimeoutMs: 5_000 });
			const outcome = watch(alice.request(BOB, "slow", {}, { timeoutMs: 0 }));

			await vi.advanceTimersByTimeAsync(10 * THIRTY_DAYS_MS);
			expect(outcome.state).toBe("pending");
			expect(wireTimeoutMs(published)).toBe(0);
		});

		it("still means no deadline as the client's own timeout", async () => {
			const { transport, published } = silentTransport();
			const alice = new AgxClient({ transport, requestTimeoutMs: 0 });
			const outcome = watch(alice.request(BOB, "slow", {}));

			await vi.advanceTimersByTimeAsync(10 * THIRTY_DAYS_MS);
			expect(outcome.state).toBe("pending");
			expect(wireTimeoutMs(published)).toBe(0);
		});
	});

	describe("the client's own timeout", () => {
		it("above the largest timer delay is held at 2147483647 ms", async () => {
			const { transport, published } = silentTransport();
			const alice = new AgxClient({ transport, requestTimeoutMs: 2 ** 31 });
			const outcome = watch(alice.request(BOB, "slow", {}));

			await vi.advanceTimersByTimeAsync(1_000);
			expect(outcome.state).toBe("pending");
			await vi.advanceTimersByTimeAsync(MAX_TIMER_DELAY_MS - 1_000 - 1);
			expect(outcome.state).toBe("pending");
			await vi.advanceTimersByTimeAsync(1);
			expect(outcome).toEqual({
				state: "rejected",
				message: "AGX request timed out after 2147483647ms",
			});
			expect(wireTimeoutMs(published)).toBe(MAX_TIMER_DELAY_MS);
		});

		it.each([
			["NaN", Number.NaN],
			["a negative number", -1],
		])("%s falls back to the 30 second default", async (_name, requestTimeoutMs) => {
			const { transport, published } = silentTransport();
			const alice = new AgxClient({ transport, requestTimeoutMs });
			const outcome = watch(alice.request(BOB, "slow", {}));

			await vi.advanceTimersByTimeAsync(DEFAULT_REQUEST_TIMEOUT_MS - 1);
			expect(outcome.state).toBe("pending");
			await vi.advanceTimersByTimeAsync(1);
			expect(outcome).toEqual({
				state: "rejected",
				message: "AGX request timed out after 30000ms",
			});
			expect(wireTimeoutMs(published)).toBe(DEFAULT_REQUEST_TIMEOUT_MS);
		});
	});
});
