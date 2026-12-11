import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setJsonMode } from "../lib/output.js";
import { setRuntimeForTests } from "../lib/runtime.js";
import { agx, capture, jsonDocuments, sandbox } from "../test/helpers.js";
import { waitCommand } from "./wait.js";

const pulls = vi.hoisted(() => ({ made: 0, answered: 0 }));

// The first `answered` pulls complete at once; any pull after them never does.
vi.mock("@nostr-agx/core", async (importOriginal) => ({
	...(await importOriginal<typeof import("@nostr-agx/core")>()),
	AgxClient: class {
		async start(): Promise<void> {}
		async pump(): Promise<{ cursor: number; dispatched: number; complete: boolean }> {
			pulls.made += 1;
			if (pulls.made > pulls.answered) {
				return new Promise(() => {});
			}
			return { cursor: 0, dispatched: 0, complete: true };
		}
		async stop(): Promise<void> {}
	},
}));

vi.mock("../lib/relay-probe.js", () => ({ probeRelay: async () => true }));

let box: ReturnType<typeof sandbox>;
let restoreRuntime: (() => void) | undefined;

beforeEach(async () => {
	box = sandbox();
	expect((await agx("identity", "new")).code).toBe(0);
	expect((await agx("config", "set", "relays", "ws://127.0.0.1:9")).code).toBe(0);
	setJsonMode(true);
});

afterEach(() => {
	vi.restoreAllMocks();
	restoreRuntime?.();
	setJsonMode(false);
	process.exitCode = undefined;
	box.restore();
});

// Timers and Date.now() are separate clocks, so a sleep can end while Date.now()
// still reads 1 ms short of the time it was meant to reach.
it.each([
	{ seconds: 1, answered: 1 },
	{ seconds: 2.5, answered: 3 },
])("a quiet $seconds s wait is not truncated when its sleeps end 1 ms early", async ({ seconds, answered }) => {
	let now = Date.now();
	vi.spyOn(Date, "now").mockImplementation(() => now);
	restoreRuntime = setRuntimeForTests({
		sleep: async (ms) => {
			now += ms - 1;
		},
	});
	pulls.made = 0;
	pulls.answered = answered;

	const run = await capture(() => waitCommand({ timeout: String(seconds), signal: new AbortController().signal }));

	expect(jsonDocuments(run.stdout).at(-1)).toMatchObject({ timedOut: true, truncated: false });
	expect(pulls.made).toBe(answered);
	expect(process.exitCode).toBeUndefined();
});
