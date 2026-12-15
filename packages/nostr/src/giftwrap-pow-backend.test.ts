import nodeCrypto from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { generateSecretKey, getEventHash, getPublicKey } from "nostr-tools";
import { getPow } from "nostr-tools/nip13";
import { describe, expect, it, vi } from "vitest";
import {
	__loadNodeSha256ForTests,
	__mineWrapForTests,
	AGX_POW_BITS,
} from "./giftwrap";
import { GIFT_WRAP_KIND } from "./kinds";
import { localSigner } from "./signer";

/**
 * Mining a gift wrap can hash with `node:crypto` (about ten times faster than
 * the JavaScript hash) or with the JavaScript hash it always used. The wrap
 * that comes out must be byte for byte the same either way: same nonce, same
 * id. The vectors below were mined with the JavaScript hash on `main` before
 * this change and are pinned here, so a hash that disagrees with the
 * JavaScript one fails in these tests, not as a wrap that cannot be sent.
 */

const PUBKEY = "ab".repeat(32);
const RECIPIENT = "cd".repeat(32);

function body(bytes: number): string {
	return Buffer.from(
		Array.from({ length: bytes }, (_, i) => (i * 31 + 7) & 255),
	).toString("base64");
}

function template(contentBytes: number, extraTags: string[][] = []) {
	return {
		kind: GIFT_WRAP_KIND,
		created_at: 1_700_000_000,
		tags: [["p", RECIPIENT], ["expiration", "1702592000"], ...extraTags],
		content: body(contentBytes),
	};
}

const VECTORS = [
	{
		what: "a receipt-sized body, 12 bits",
		bytes: 9,
		bits: 12,
		nonce: "15295",
		id: "00032be3c58fe557529272a6314f48b34594f67d77a97014bbbb459098cba5f9",
	},
	{
		what: "a 3 KB body, 12 bits",
		bytes: 3000,
		bits: 12,
		nonce: "176",
		id: "000d09e0b90590bdd7cccb50eae6d4f3f7eda61df706f9e6f0d61b21cda5a63c",
	},
	{
		what: "a 30 KB body, 12 bits",
		bytes: 30000,
		bits: 12,
		nonce: "13700",
		id: "000c09e8fd471d679f6e0cc24ee4d1e6781b91f88de7e8938ded3bab489e5b3a",
	},
	{
		what: "a 500 byte body, 8 bits",
		bytes: 500,
		bits: 8,
		nonce: "225",
		id: "00190274223e78428e81398c56e0382c415ffbba3f9c9820b496bc0d34f429d5",
	},
];

function nonceOf(tags: string[][]): string | undefined {
	return tags.find((t) => t[0] === "nonce")?.[1];
}

describe.each([
	["the JavaScript hash", false],
	["node:crypto", true],
])("mining with %s", (_name, useNode) => {
	async function hasher() {
		if (!useNode) return undefined;
		const loaded = await __loadNodeSha256ForTests();
		if (!loaded) throw new Error("node:crypto should load on Node");
		return loaded;
	}

	// The 30 KB row hashes a 40,000 character body 13,700 times, which takes the
	// JavaScript hash a few seconds on a quiet machine and more than the default
	// 5 s on a busy one. A table has one limit for all its rows; the other three
	// rows finish in well under a second.
	it.each(VECTORS)("finds the pinned nonce and id for $what", async (v) => {
		const mined = __mineWrapForTests(
			template(v.bytes),
			PUBKEY,
			v.bits,
			await hasher(),
		);
		expect(nonceOf(mined.tags)).toBe(v.nonce);
		expect(getEventHash(mined)).toBe(v.id);
	}, 60_000);

	it.skipIf(!useNode)(
		"does the hashing with node:crypto's own copy of the hash state",
		async () => {
			// Same answer from two hashes proves nothing about WHICH one worked.
			// Every attempt copies the hashed prefix, so a miner that is really
			// on node:crypto copies on node:crypto's Hash, once per attempt.
			const newHash = await hasher();
			const copy = vi.spyOn(nodeCrypto.Hash.prototype, "copy");
			try {
				copy.mockClear();
				__mineWrapForTests(template(3000), PUBKEY, 12, newHash);
				// The pinned nonce for this body is 176: 176 attempts.
				expect(copy.mock.calls.length).toBeGreaterThanOrEqual(176);
			} finally {
				copy.mockRestore();
			}
		},
	);

	it("gives the same answer when asked twice in a row (no state carried over)", async () => {
		const newHash = await hasher();
		const first = __mineWrapForTests(template(3000), PUBKEY, 12, newHash);
		const other = __mineWrapForTests(template(500), PUBKEY, 12, newHash);
		const again = __mineWrapForTests(template(3000), PUBKEY, 12, newHash);
		expect(nonceOf(first.tags)).toBe(nonceOf(again.tags));
		expect(nonceOf(other.tags)).not.toBeUndefined();
	});

	it("throws rather than return a nonce mined against the wrong bytes", async () => {
		// A tag ahead of the nonce carrying the placeholder text moves the split;
		// the one real hash of the finished event has to catch it on this path too.
		const newHash = await hasher();
		expect(() =>
			__mineWrapForTests(
				template(9, [["x", "__AGX_NONCE__"]]),
				PUBKEY,
				12,
				newHash,
			),
		).toThrow(/NIP-13/);
	});
});

/** A stand-in for a `node:crypto` that has `createHash` but hashes wrongly:
 * it can be copied and finished, and always answers 32 zero bytes. */
function wrongHash(): {
	update(): unknown;
	copy(): unknown;
	digest(): Uint8Array;
} {
	const hash = {
		update: () => hash,
		copy: () => wrongHash(),
		digest: () => new Uint8Array(32),
	};
	return hash;
}

describe("loading node:crypto", () => {
	it("hands back a hash when node:crypto is there", async () => {
		const loaded = await __loadNodeSha256ForTests();
		expect(loaded).toBeTypeOf("function");
	});

	it.each([
		["the import fails", () => Promise.reject(new Error("no node:crypto"))],
		["it has no createHash", () => Promise.resolve({})],
		[
			"sha256 is not available",
			() =>
				Promise.resolve({
					createHash: () => {
						throw new Error("sha256 disabled");
					},
				}),
		],
			[
				// What a browser bundler's crypto stand-in looks like: it can make a
				// hash and finish it, but mining copies the hashed prefix every time.
				"its hash cannot be copied",
				() =>
					Promise.resolve({
						// Hashes correctly, so only the missing copy() can give it away.
						createHash: (name: string) => {
							const real = nodeCrypto.createHash(name);
							return {
								update(data: Uint8Array) {
									real.update(data);
									return this;
								},
								digest: () => real.digest(),
							};
						},
					}),
			],
			[
				"its SHA-256 gives a different answer from the JavaScript one",
				() => Promise.resolve({ createHash: () => wrongHash() }),
			],
	])("answers null, so mining falls back to the JavaScript hash, when %s", async (_what, importer) => {
		expect(await __loadNodeSha256ForTests(importer as never)).toBeNull();
	});
});

describe("a wrap made by wrapRumor", () => {
	async function sendOnce() {
		const { signMessageEvent } = await import("./events");
		return signMessageEvent({
			signer: localSigner(generateSecretKey()),
			recipientPubkey: getPublicKey(generateSecretKey()),
			text: "hello",
			nowSec: 1_800_000_000,
		});
	}

	it("is mined with node:crypto when it is available", async () => {
		const spy = vi.spyOn(nodeCrypto, "createHash");
		const copy = vi.spyOn(nodeCrypto.Hash.prototype, "copy");
		syncBuiltinESMExports();
		try {
			vi.resetModules();
			// The first wrap loads node:crypto, which tries SHA-256 once. Only a
			// call made after that can be the mining itself.
			await sendOnce();
			const callsBefore = spy.mock.calls.length;
			const copiesBefore = copy.mock.calls.length;
			expect(callsBefore).toBeGreaterThan(0);
			const { event } = await sendOnce();
			expect(getPow(event.id)).toBeGreaterThanOrEqual(AGX_POW_BITS);
			expect(spy.mock.calls.length).toBeGreaterThan(callsBefore);
			expect(spy).toHaveBeenLastCalledWith("sha256");
			// Calling createHash is not mining with it: the attempts copy the hash.
			expect(copy.mock.calls.length).toBeGreaterThan(copiesBefore);
		} finally {
			copy.mockRestore();
			spy.mockRestore();
			syncBuiltinESMExports();
		}
	});

	it("is still a valid, mined wrap when node:crypto cannot be loaded", async () => {
		vi.resetModules();
		vi.doMock("node:crypto", () => {
			throw new Error("node:crypto is not available here");
		});
		try {
			const { event } = await sendOnce();
			expect(getPow(event.id)).toBeGreaterThanOrEqual(AGX_POW_BITS);
		} finally {
			vi.doUnmock("node:crypto");
			vi.resetModules();
		}
	});
});
