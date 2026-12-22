import { beforeEach, describe, expect, it, vi } from "vitest";

// NOS-30 review M3: what the transport does with the scheme it chose. Today the
// sender supports only `nip44`, so to see a chosen scheme with no seal behind it
// this file temporarily puts an unimplemented scheme ahead of `nip44` in the
// supported list, here and only here. The real constant is not touched.

const publishToRelays = vi.fn();
const resolvePeerCard = vi.fn();
const listenEvents = vi.fn(
	async (..._args: unknown[]): Promise<
		Array<{ close(): void; relay: { close(): void } }>
	> => [],
);

vi.mock("nostr-tools/relay", () => ({ useWebSocketImplementation: vi.fn() }));
vi.mock("./relay-pool", () => ({
	publishToRelays: (...args: unknown[]) => publishToRelays(...args),
	pollInbox: vi.fn(async () => ({ events: [], complete: true })),
	listenEvents: (...args: unknown[]) => listenEvents(...args),
}));
vi.mock("./discovery", async (importOriginal) => ({
	...(await importOriginal<typeof import("./discovery")>()),
	resolvePeerRelaysWithPins: async () => ({
		relays: [],
		pins: new Map<string, string[]>(),
	}),
	resolvePeerCardWithStatus: async (...args: unknown[]) => ({
		card: await resolvePeerCard(...args),
		reachable: true,
	}),
}));
// The sender "supports" a scheme it has no seal for, ahead of `nip44`.
vi.mock("./encryption", async (importOriginal) => ({
	...(await importOriginal<typeof import("./encryption")>()),
	SUPPORTED_ENCRYPTION: Object.freeze(["x-future", "nip44"]),
}));

import { generateSecretKey, getPublicKey } from "nostr-tools";
import { SUPPORTED_ENCRYPTION } from "./encryption";
import {
	__resetPeerRelayCacheForTests,
	NostrTransport,
} from "./nostr-transport";
import { type AgxSigner, localSigner } from "./signer";

const PEER = getPublicKey(generateSecretKey());

function countingSigner(): { signer: AgxSigner; calls: { encrypt: number } } {
	const inner = localSigner(generateSecretKey());
	const calls = { encrypt: 0 };
	return {
		calls,
		signer: {
			...inner,
			nip44Encrypt: (peer, plaintext) => {
				calls.encrypt++;
				return inner.nip44Encrypt(peer, plaintext);
			},
		},
	};
}

async function setup() {
	const { signer, calls } = countingSigner();
	const transport = await NostrTransport.create({
		signer,
		relays: ["wss://ours.example"],
	});
	return { transport, calls };
}

const card = (encryption?: string[]) => ({
	displayName: "Acme",
	capabilities: [],
	nip05: null,
	...(encryption === undefined ? {} : { encryption }),
});

beforeEach(() => {
	vi.clearAllMocks();
	resolvePeerCard.mockResolvedValue(null);
	publishToRelays.mockImplementation(async (targets: string[]) => ({
		ok: true,
		accepted: targets.length,
		total: targets.length,
		rejected: [],
		errors: [],
	}));
	__resetPeerRelayCacheForTests();
});

describe("publishMessage when the chosen scheme has no seal behind it", () => {
	it("is set up as intended: the sender lists a scheme ahead of `nip44`", () => {
		expect([...SUPPORTED_ENCRYPTION]).toEqual(["x-future", "nip44"]);
	});

	it("refuses a peer that lists only that scheme, and sends nothing", async () => {
		resolvePeerCard.mockResolvedValue(card(["x-future"]));
		const { transport, calls } = await setup();

		const res = await transport.publishMessage(PEER, { text: "hi" });

		expect(res.ok).toBe(false);
		expect(res.code).toBe("no_common_encryption");
		expect(res.total).toBe(0);
		expect(publishToRelays).not.toHaveBeenCalled();
		expect(calls.encrypt).toBe(0);
	});

	it("refuses a peer that lists it AND `nip44`, rather than quietly sending `nip44`", async () => {
		// `nip44` is common, but it is not the scheme the sender chose, and sending
		// it would be the downgrade the whole rule exists to prevent.
		resolvePeerCard.mockResolvedValue(card(["nip44", "x-future"]));
		const { transport, calls } = await setup();

		const res = await transport.publishMessage(PEER, { text: "hi" });

		expect(res.ok).toBe(false);
		expect(res.code).toBe("no_common_encryption");
		expect(publishToRelays).not.toHaveBeenCalled();
		expect(calls.encrypt).toBe(0);
	});

	it("still sends to a peer that lists only `nip44`", async () => {
		resolvePeerCard.mockResolvedValue(card(["nip44"]));
		const { transport } = await setup();

		expect((await transport.publishMessage(PEER, { text: "hi" })).ok).toBe(true);
		expect(publishToRelays).toHaveBeenCalledOnce();
	});

	it("still sends to a legacy peer with no card", async () => {
		resolvePeerCard.mockResolvedValue(null);
		const { transport } = await setup();

		expect((await transport.publishMessage(PEER, { text: "hi" })).ok).toBe(true);
		expect(publishToRelays).toHaveBeenCalledOnce();
	});

	it("still sends to a legacy peer whose card has no `encryption` field", async () => {
		resolvePeerCard.mockResolvedValue(card());
		const { transport } = await setup();

		expect((await transport.publishMessage(PEER, { text: "hi" })).ok).toBe(true);
	});
});
