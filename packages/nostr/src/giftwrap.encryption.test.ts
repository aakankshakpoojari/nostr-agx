import { generateSecretKey, getPublicKey } from "nostr-tools";
import { describe, expect, it } from "vitest";
import { AgxNoCommonEncryptionError } from "./encryption";
import { openMessageEvent, signMessageEvent } from "./events";
import { type AgxSigner, localSigner } from "./signer";

// NOS-30 review M3: the seal is built from the scheme the sender chose, and a
// scheme this build has no seal for fails closed. It must never fall back to
// `nip44`, which would send the peer a weaker seal than the one it was promised.

const NOW = 1_800_000_000;
const recipientSecret = generateSecretKey();
const RECIPIENT = getPublicKey(recipientSecret);
const recipient = localSigner(recipientSecret);

function countingSigner(): { signer: AgxSigner; calls: { encrypt: number; sign: number } } {
	const inner = localSigner(generateSecretKey());
	const calls = { encrypt: 0, sign: 0 };
	return {
		calls,
		signer: {
			...inner,
			signEvent: (template) => {
				calls.sign++;
				return inner.signEvent(template);
			},
			nip44Encrypt: (peer, plaintext) => {
				calls.encrypt++;
				return inner.nip44Encrypt(peer, plaintext);
			},
		},
	};
}

function send(signer: AgxSigner, encryption?: string) {
	return signMessageEvent({
		signer,
		recipientPubkey: RECIPIENT,
		text: "hello",
		nowSec: NOW,
		...(encryption === undefined ? {} : { encryption }),
	});
}

describe("signMessageEvent: the scheme the seal is built with", () => {
	it("seals as `nip44` when no scheme is named, as it always has", async () => {
		const { signer } = countingSigner();
		const { event } = await send(signer);
		expect((await openMessageEvent({ signer: recipient, event }))?.text).toBe("hello");
	});

	it("seals as `nip44` when `nip44` is named", async () => {
		const { signer } = countingSigner();
		const { event } = await send(signer, "nip44");
		expect((await openMessageEvent({ signer: recipient, event }))?.text).toBe("hello");
	});

	it("refuses a scheme it has no seal for, with the typed error", async () => {
		const { signer } = countingSigner();
		await expect(send(signer, "x-future")).rejects.toBeInstanceOf(
			AgxNoCommonEncryptionError,
		);
	});

	it("does not encrypt or sign anything before refusing, so nothing falls back to `nip44`", async () => {
		const { signer, calls } = countingSigner();
		await send(signer, "x-future").catch(() => undefined);
		expect(calls.encrypt).toBe(0);
		expect(calls.sign).toBe(0);
	});

	it("treats an empty or differently-cased name as unknown", async () => {
		const { signer } = countingSigner();
		await expect(send(signer, "")).rejects.toBeInstanceOf(AgxNoCommonEncryptionError);
		await expect(send(signer, "NIP44")).rejects.toBeInstanceOf(
			AgxNoCommonEncryptionError,
		);
	});
});
