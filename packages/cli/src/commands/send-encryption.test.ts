import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgxCliError, EXIT } from "../lib/errors.js";
import { agx, capture, sandbox } from "../test/helpers.js";
import { sendCommand } from "./send.js";

// NOS-30 review M2: `agx send` to a peer whose Agent Card lists no encryption
// scheme this agx can send used to say "Shorten the message and resend." because
// every refusal that contacted no relay was treated as a message-size problem.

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

function refusal(code?: string) {
	return {
		ok: false,
		eventId: "",
		contextId: "",
		accepted: 0,
		total: 0,
		rejected: [],
		errors: ["No common encryption scheme: this peer's Agent Card lists none that this agent can send (it sends: nip44). Nothing was sent."],
		...(code === undefined ? {} : { code }),
	};
}

async function failure(): Promise<AgxCliError> {
	const self = await newIdentity();
	return (await capture(() => sendCommand(self, "hi", {})).then(
		(run) => run.value,
		(error: unknown) => error,
	)) as AgxCliError;
}

describe("agx send to a peer with no encryption scheme in common", () => {
	it("says so, and does not tell the user to shorten the message", async () => {
		mocks.publishMessage.mockResolvedValue(refusal("no_common_encryption"));

		const error = await failure();

		expect(error).toBeInstanceOf(AgxCliError);
		expect(error.message).toMatch(/no common encryption scheme/i);
		expect(error.remediation).not.toMatch(/shorten/i);
		expect(error.remediation).toMatch(/Agent Card/);
		expect(error.remediation).toMatch(/nip44/);
		expect(error.exitCode).toBe(EXIT.remote);
		expect(mocks.stop).toHaveBeenCalledOnce();
	});

	it("keeps 'shorten the message' for a refusal that is about the message", async () => {
		mocks.publishMessage.mockResolvedValue({
			...refusal(),
			errors: ["Message body is too long (30000 characters; limit 27400)."],
		});

		const error = await failure();

		expect(error.remediation).toMatch(/shorten the message/i);
		expect(error.exitCode).toBe(EXIT.usage);
	});
});
