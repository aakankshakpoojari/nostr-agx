import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EXIT } from "../lib/errors.js";
import { buildProgram } from "../program.js";
import { agx, capture, sandbox } from "../test/helpers.js";
import { parseRequestTimeout, sendCommand } from "./send.js";

const mocks = vi.hoisted(() => ({
	createTransport: vi.fn(),
	publishMessage: vi.fn(),
	stop: vi.fn(async () => undefined),
}));

vi.mock("../lib/transport.js", () => ({
	createTransport: mocks.createTransport,
	makeLogger: () => undefined,
}));

let box: ReturnType<typeof sandbox>;

beforeEach(() => {
	box = sandbox();
	vi.clearAllMocks();
	mocks.createTransport.mockImplementation(async () => ({
		publishMessage: mocks.publishMessage,
		stop: mocks.stop,
	}));
	mocks.publishMessage.mockResolvedValue({
		ok: true,
		eventId: "evt1",
		contextId: "ctx1",
		accepted: 1,
		total: 1,
		rejected: [],
		errors: [],
	});
});

afterEach(() => box.restore());

async function newIdentity(): Promise<string> {
	expect((await agx("identity", "new")).code).toBe(0);
	const shown = await agx("identity", "show");
	const npub = /npub1[0-9a-z]+/.exec(shown.stdout)?.[0];
	if (!npub) {
		throw new Error("no npub in `identity show` output");
	}
	return npub;
}

describe("sendCommand transport lifecycle", () => {
	it("stops the transport after a successful send", async () => {
		const self = await newIdentity();
		const { value } = await capture(() => sendCommand(self, "hi", {}));
		expect(value).toBeUndefined();
		expect(mocks.publishMessage).toHaveBeenCalledOnce();
		expect(mocks.stop).toHaveBeenCalledOnce();
	});

	it("stops the transport when publishing fails", async () => {
		const self = await newIdentity();
		mocks.publishMessage.mockResolvedValue({
			ok: false,
			eventId: "",
			contextId: "",
			accepted: 0,
			total: 0,
			rejected: [],
			errors: ["message too long"],
		});
		await expect(
			capture(() => sendCommand(self, "hi", {})).then((run) => run.value),
		).rejects.toThrow(/message too long/);
		expect(mocks.stop).toHaveBeenCalledOnce();
	});
});

describe("requestCommand --timeout", () => {
	const RANGE_MESSAGE = "--timeout must be a whole number of milliseconds from 1 to 2147483647.";
	const TRANSPORT_REACHED = "transport stub reached";
	/** The whole error output with colour codes removed: one line, the fixed message. */
	const errorOutput = (stderr: string) => stderr.replace(/\u001b\[[0-9;]*m/g, "").trim();

	beforeEach(() => {
		// A request that gets past --timeout validation stops here, so a test
		// never waits on a relay, and a bad value that is let through shows up as
		// a call to createTransport.
		mocks.createTransport.mockRejectedValue(new Error(TRANSPORT_REACHED));
	});

	it.each(["abc", "30s", "", "0", "-5", "+5", "+0", "1.5", "Infinity", "2147483648", "3000000000"])(
		"rejects --timeout %j before it opens any connection",
		{ timeout: 5_000 },
		async (timeout) => {
			const self = await newIdentity();
			const run = await agx("request", self, "agx.ping", "--timeout", timeout);
			expect(run.code).toBe(EXIT.usage);
			expect(errorOutput(run.stderr)).toBe(`✗ ${RANGE_MESSAGE}`);
			if (timeout !== "") {
				expect(run.stderr).not.toContain(timeout);
			}
			expect(mocks.createTransport).not.toHaveBeenCalled();
		},
	);

	it("checks --timeout before it looks for an identity", { timeout: 5_000 }, async () => {
		const run = await agx("request", "someone", "agx.ping", "--timeout", "abc");
		expect(run.code).toBe(EXIT.usage);
		expect(errorOutput(run.stderr)).toBe(`✗ ${RANGE_MESSAGE}`);
	});

	it.each(["1", "30000", "2147483647", " 500 "])(
		"lets --timeout %j through to the transport",
		{ timeout: 5_000 },
		async (timeout) => {
			const self = await newIdentity();
			const run = await agx("request", self, "agx.ping", "--timeout", timeout);
			expect(run.code).toBe(EXIT.generic);
			expect(run.stderr).toContain(TRANSPORT_REACHED);
			expect(run.stderr).not.toContain(RANGE_MESSAGE);
			expect(mocks.createTransport).toHaveBeenCalledOnce();
		},
	);

	it("still defaults to 30 seconds when --timeout is not given", { timeout: 5_000 }, async () => {
		const self = await newIdentity();
		const run = await agx("request", self, "agx.ping");
		expect(run.stderr).toContain(TRANSPORT_REACHED);
		expect(run.stderr).not.toContain(RANGE_MESSAGE);
	});
});

describe("parseRequestTimeout", () => {
	it.each([
		[undefined, 30_000],
		["1", 1],
		["500", 500],
		[" 500 ", 500],
		["007", 7],
		["2147483647", 2_147_483_647],
	])("reads %j as %i ms", (value, ms) => {
		expect(parseRequestTimeout(value)).toBe(ms);
	});

	it("uses the same default for `agx request --timeout` as for no value at all", () => {
		const request = buildProgram().commands.find((cmd) => cmd.name() === "request");
		const timeout = request?.options.find((option) => option.long === "--timeout");
		expect(timeout).toBeDefined();
		expect(parseRequestTimeout(timeout?.defaultValue as string | undefined)).toBe(
			parseRequestTimeout(undefined),
		);
		expect(parseRequestTimeout(timeout?.defaultValue as string | undefined)).toBe(30_000);
	});
});
