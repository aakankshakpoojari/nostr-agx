import { describe, expect, it, vi } from "vitest";
import { ApiError } from "./http.js";
import { type OperationDeps, sendMessage } from "./operations.js";

// NOS-30 review M2: the gateway answered a peer with no common encryption
// scheme as HTTP 400 `message_rejected`, which tells the caller its own request
// was malformed. It is a conflict with the peer's state, and has its own code.

const PEER = "b".repeat(64);

function deps(result: Record<string, unknown>): { deps: OperationDeps; release: ReturnType<typeof vi.fn> } {
	const release = vi.fn();
	return {
		release,
		deps: {
			npub: "npub1gateway",
			relays: [],
			publicKey: "a".repeat(64),
			transport: { publishMessage: vi.fn(async () => result) },
			guard: { admit: () => ({ refused: null, release }) },
		} as unknown as OperationDeps,
	};
}

const REFUSED = {
	ok: false,
	eventId: "",
	contextId: "ctx",
	accepted: 0,
	total: 0,
	rejected: [],
	errors: ["No common encryption scheme: this peer's Agent Card lists none that this agent can send (it sends: nip44). Nothing was sent."],
};

async function failure(result: Record<string, unknown>): Promise<ApiError> {
	const { deps: d } = deps(result);
	return (await sendMessage(d, { peer: PEER, text: "hi" }).catch((error: unknown) => error)) as ApiError;
}

describe("POST /v1/messages to a peer with no encryption scheme in common", () => {
	it("answers 409 `no_common_encryption`, with our own words", async () => {
		const error = await failure({ ...REFUSED, code: "no_common_encryption" });

		expect(error).toBeInstanceOf(ApiError);
		expect(error.status).toBe(409);
		expect(error.code).toBe("no_common_encryption");
		expect(error.message).toMatch(/no common encryption scheme/i);
		expect(error.message).toMatch(/nothing was sent/i);
	});

	it("does not count the message against the loop bounds, as for any undelivered message", async () => {
		const { deps: d, release } = deps({ ...REFUSED, code: "no_common_encryption" });

		await sendMessage(d, { peer: PEER, text: "hi" }).catch(() => undefined);

		expect(release).toHaveBeenCalledOnce();
	});

	it("keeps 400 `message_rejected` for a refusal that is about the message", async () => {
		const error = await failure({ ...REFUSED, errors: ["Message body is too long."] });

		expect(error.status).toBe(400);
		expect(error.code).toBe("message_rejected");
	});
});
