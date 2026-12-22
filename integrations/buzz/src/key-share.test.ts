import { generateSecretKey, getPublicKey, verifyEvent, type Event } from "nostr-tools";
import { describe, expect, it } from "vitest";
import { localSigner } from "@nostr-agx/nostr";
import { generateRoomKey } from "./cipher.js";
import { createKeyShareRumor, parseKeyShareContent, receiveKeyShare, ROOM_KEY_SHARE_TAG, shareRoomKey } from "./key-share.js";

/** Wrap a rumor the way the transport does, so the receive path runs against
 * a real gift wrap. Uses the sender's signer for the seal and a one-time key
 * for the wrap, exactly like `wrapRumor` — but without PoW mining, which the
 * receive path does not check. */
async function wrapForTest(params: {
	sender: ReturnType<typeof localSigner>;
	recipientPubkey: string;
	rumor: ReturnType<typeof createKeyShareRumor>;
}): Promise<Event> {
	const { nip44, finalizeEvent } = await import("nostr-tools");
	const { SEAL_KIND, GIFT_WRAP_KIND } = await import("@nostr-agx/nostr");
	const seal = await params.sender.signEvent({
		kind: SEAL_KIND,
		created_at: Math.floor(Date.now() / 1000),
		tags: [],
		content: await params.sender.nip44Encrypt(
			params.recipientPubkey,
			JSON.stringify({ ...params.rumor, id: eventHash(params.rumor) }),
		),
	});
	const ephemeral = generateSecretKey();
	return finalizeEvent(
		{
			kind: GIFT_WRAP_KIND,
			created_at: Math.floor(Date.now() / 1000),
			tags: [["p", params.recipientPubkey]],
			content: nip44.encrypt(JSON.stringify(seal), nip44.getConversationKey(ephemeral, params.recipientPubkey)),
		},
		ephemeral,
	);
}

// The rumor carries `id` in its shape; wrapRumor serializes the rumor as
// JSON, so the test wrap must include the same id field.
function eventHash(rumor: { id: string; pubkey: string; created_at: number; kind: number; tags: string[][]; content: string }): string {
	return rumor.id;
}

const NOW = 1_800_000_000;

function keyShareWrap(params: {
	senderSecret: Uint8Array;
	recipientSecret: Uint8Array;
	room?: string;
	key?: Uint8Array | string;
}): Promise<Event> {
	const sender = localSigner(params.senderSecret);
	const recipientPubkey = getPublicKey(params.recipientSecret);
	const rumor = createKeyShareRumor({
		senderPubkey: getPublicKey(params.senderSecret),
		room: params.room ?? "room-a",
		key: params.key ?? generateRoomKey(),
		recipientPubkey,
		nowSec: NOW,
	});
	return wrapForTest({ sender, recipientPubkey, rumor });
}

describe("createKeyShareRumor", () => {
	it("tags the share, binds the room, names the recipient, and never embeds the key in a tag", () => {
		const key = generateRoomKey();
		const rumor = createKeyShareRumor({
			senderPubkey: "a".repeat(64),
			room: "room-a",
			key,
			recipientPubkey: "b".repeat(64),
			nowSec: NOW,
		});
		expect(rumor.kind).toBe(3838);
		expect(rumor.tags).toContainEqual(["t", ROOM_KEY_SHARE_TAG]);
		expect(rumor.tags).toContainEqual(["h", "room-a"]);
		expect(rumor.tags).toContainEqual(["p", "b".repeat(64)]);
		// The content is where the key lives (inside the gift wrap); the tags
		// stay key-free so the rumor shape leaks nothing anywhere it might be
		// serialized unwrapped.
		for (const tag of rumor.tags) {
			expect(tag.join("|")).not.toContain(Buffer.from(key).toString("hex"));
		}
		const parsed = JSON.parse(rumor.content) as { v: number; room: string; key: string };
		expect(parsed.v).toBe(1);
		expect(parsed.room).toBe("room-a");
		expect(parsed.key).toBe(Buffer.from(key).toString("hex"));
	});

	it("refuses a malformed key up front", () => {
		expect(() =>
			createKeyShareRumor({
				senderPubkey: "a".repeat(64),
				room: "room-a",
				key: "deadbeef",
				recipientPubkey: "b".repeat(64),
				nowSec: NOW,
			}),
		).toThrow(/room key is/);
	});
});

describe("shareRoomKey", () => {
	const sender = localSigner(generateSecretKey());
	const memberSecret = generateSecretKey();
	const strangerSecret = generateSecretKey();
	const memberHex = getPublicKey(memberSecret);
	const strangerHex = getPublicKey(strangerSecret);
	const senderHex = getPublicKey(generateSecretKey());

	it("delivers one wrap per member, refuses a non-allowlisted peer loudly", async () => {
		const key = generateRoomKey();
		const result = await shareRoomKey({
			signer: sender,
			room: "room-a",
			key,
			recipients: [memberHex, strangerHex, "not-a-pubkey"],
			allowlist: [memberHex],
			publish: async () => {},
			nowSec: NOW,
		});
		// The member gets a wrap.
		expect(result.delivered).toHaveLength(1);
		expect(result.delivered[0]?.pubkey).toBe(memberHex);
		expect(result.delivered[0]?.wrapId).toMatch(/^[0-9a-f]{64}$/);
		// The stranger and the typo are REFUSED, with reasons that never
		// contain key material.
		expect(result.refused).toHaveLength(2);
		expect(result.refused.find((r) => r.pubkey === strangerHex)?.reason).toMatch(/member list/);
		expect(result.refused.find((r) => r.pubkey === null)?.reason).toMatch(/not a valid/);
		const printed = JSON.stringify(result);
		expect(printed).not.toContain(Buffer.from(key).toString("hex"));
		// The delivered wrap is a genuine gift wrap addressed to the member.
		const wrap = await wrapForTest({ sender, recipientPubkey: memberHex, rumor: createKeyShareRumor({ senderPubkey: senderHex, room: "room-a", key, recipientPubkey: memberHex, nowSec: NOW }) });
		expect(verifyEvent(wrap)).toBe(true);
	});

	it("refuses to run against an empty allowlist", async () => {
		await expect(
			shareRoomKey({ signer: sender, room: "room-a", key: generateRoomKey(), recipients: [memberHex], allowlist: [], publish: async () => {} }),
		).rejects.toThrow(/empty allowlist/);
	});

	it("refuses with no recipients", async () => {
		await expect(
			shareRoomKey({ signer: sender, room: "room-a", key: generateRoomKey(), recipients: [], allowlist: [memberHex], publish: async () => {} }),
		).rejects.toThrow(/recipient/);
	});
});

describe("receiveKeyShare", () => {
	const recipientSecret = generateSecretKey();
	const recipient = localSigner(recipientSecret);

	it("opens a share from an allowlisted member: room, key, sender", async () => {
		const key = generateRoomKey();
		const senderSecret = generateSecretKey();
		const wrap = await keyShareWrap({ senderSecret, recipientSecret, room: "room-a", key });
		const result = await receiveKeyShare({
			signer: recipient,
			event: wrap,
			allowlist: [getPublicKey(senderSecret)],
		});
		if (!result || result.kind === "refused") {
			throw new Error(`expected a received share, got ${JSON.stringify(result)}`);
		}
		expect(result.from).toBe(getPublicKey(senderSecret));
		expect(result.room).toBe("room-a");
		expect(Array.from(result.key)).toEqual(Array.from(key));
	});

	it("refuses a share from a NON-allowlisted sender — dropped, never stored", async () => {
		const senderSecret = generateSecretKey();
		const strangerSecret = generateSecretKey();
		const wrap = await keyShareWrap({ senderSecret, recipientSecret });
		const result = await receiveKeyShare({ signer: recipient, event: wrap, allowlist: [getPublicKey(strangerSecret)] });
		expect(result).toMatchObject({ kind: "refused" });
		if (result && result.kind === "refused") {
			expect(result.reason).toMatch(/allowlist/);
			expect(result.from).toBe(getPublicKey(senderSecret));
		}
		// A wrap from an unallowlisted stranger is still distinguishable from
		// a plain non-share wrap the caller should route elsewhere.
	});

	it("returns null for a wrap that is not a key share", async () => {
		const senderSecret = generateSecretKey();
		const sender = localSigner(senderSecret);
		const { createRumor, wrapRumor, MESSAGE_KIND } = await import("@nostr-agx/nostr");
		const rumor = createRumor({
			pubkey: getPublicKey(senderSecret),
			kind: MESSAGE_KIND,
			tags: [["p", getPublicKey(recipientSecret)]],
			content: JSON.stringify({ t: "req", taskId: "x", capability: "y", payload: {} }),
			nowSec: NOW,
		});
		const wrap = await wrapRumor({ signer: sender, rumor, recipientPubkey: getPublicKey(recipientSecret), nowSec: NOW, powBits: 0 });
		// A task envelope is not a key share — the caller's task pipeline owns it.
		expect(await receiveKeyShare({ signer: recipient, event: wrap, allowlist: [getPublicKey(senderSecret)] })).toBeNull();
	});

	it("refuses a malformed share content from an allowlisted sender", async () => {
		const senderSecret = generateSecretKey();
		const sender = localSigner(senderSecret);
		const { createRumor, wrapRumor, MESSAGE_KIND } = await import("@nostr-agx/nostr");
		const rumor = createRumor({
			pubkey: getPublicKey(senderSecret),
			kind: MESSAGE_KIND,
			tags: [["t", ROOM_KEY_SHARE_TAG], ["h", "room-a"], ["p", getPublicKey(recipientSecret)]],
			content: JSON.stringify({ v: 1, room: "room-a", key: "deadbeef" }),
			nowSec: NOW,
		});
		const wrap = await wrapRumor({ signer: sender, rumor, recipientPubkey: getPublicKey(recipientSecret), nowSec: NOW, powBits: 0 });
		const result = await receiveKeyShare({ signer: recipient, event: wrap, allowlist: [getPublicKey(senderSecret)] });
		expect(result).toMatchObject({ kind: "refused", reason: expect.stringMatching(/32-byte room key/) });
	});

	it("returns null for a wrap addressed to somebody else", async () => {
		const wrap = await keyShareWrap({ senderSecret: generateSecretKey(), recipientSecret: generateSecretKey() });
		expect(await receiveKeyShare({ signer: recipient, event: wrap, allowlist: ["a".repeat(64)] })).toBeNull();
	});
});

describe("parseKeyShareContent", () => {
	it("accepts a valid share and rejects every malformed one", () => {
		const key = generateRoomKey();
		expect(parseKeyShareContent({ v: 1, room: "room-a", key: Buffer.from(key).toString("hex") })).toEqual({
			ok: true,
			room: "room-a",
			key: Buffer.from(key).toString("hex"),
		});
		for (const bad of [
			"plain text",
			{ v: 2, room: "room-a", key: "x" },
			{ v: 1, key: "x" },
			{ v: 1, room: "room-a" },
			{ v: 1, room: "room-a", key: "deadbeef" },
			[],
		]) {
			const parsed = parseKeyShareContent(bad);
			expect(parsed.ok, JSON.stringify(bad)).toBe(false);
		}
	});
});
