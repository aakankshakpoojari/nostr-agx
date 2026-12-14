/**
 * NIP-OA — Owner Attestation (docs/nips/NIP-OA.md in the Buzz checkout).
 *
 * An owner key authorizes an agent key to publish events under the agent's
 * OWN authorship via a reusable `auth` tag:
 *
 *     ["auth", <owner-pubkey-hex>, <conditions>, <sig-hex>]
 *
 * The signature is BIP-340 Schnorr over SHA-256 of
 * `nostr:agent-auth:<agent-pubkey>:<conditions>`; the agent's secret key is
 * never involved in minting it. The tag is a reusable capability: one minted
 * attestation covers every event that satisfies its conditions, and it rides
 * on the NIP-42 AUTH event so a relay's membership gate can admit the agent
 * THROUGH ITS OWNER'S membership (`agent_owner_pubkey` in Buzz's AuthContext)
 * — room-level management then governs participation as usual.
 */
import { createHash } from "node:crypto";
import { schnorr } from "@noble/curves/secp256k1.js";

/** The one minted credential, stored as-is (public material; nothing here is
 * secret — the owner's key is only needed to MINT, never to USE). */
export interface OwnerAttestation {
	/** The OWNER's 32-byte x-only pubkey, lowercase hex. */
	owner: string;
	/** Zero or more clauses (`kind=9`, `created_at<…`), `&`-joined. The empty
	 * string imposes no additional event constraints. */
	conditions: string;
	/** The owner's Schnorr signature over the preimage digest, 128-char hex. */
	sig: string;
}

/** NIP-OA's domain separator, part of the signed preimage verbatim. */
export const AGENT_AUTH_DOMAIN = "nostr:agent-auth:";

const HEX64 = /^[0-9a-f]{64}$/;
/** A Schnorr signature is 64 bytes — 128 hex characters. */
const HEX128 = /^[0-9a-f]{128}$/;

/** The exact UTF-8 byte sequence the owner signs. Clause order is part of the
 * preimage and MUST NOT be normalized. */
export function attestationPreimage(agentPubkeyHex: string, conditions: string): string {
	return `${AGENT_AUTH_DOMAIN}${agentPubkeyHex}:${conditions}`;
}

function sha256(text: string): Buffer {
	return createHash("sha256").update(text, "utf8").digest();
}

/** Validate a conditions string per NIP-OA: `&`-joined clauses of
 * `kind=<n>` (0..65535, canonical decimal), `created_at<n` and `created_at>n`
 * (0..2^32-1). No whitespace, no empty clauses, no leading zeros. */
export function assertAttestationConditions(conditions: string): void {
	if (conditions === "") {
		return;
	}
	if (/\s/.test(conditions)) {
		throw new Error("attestation conditions must not contain whitespace");
	}
	const clauses = conditions.split("&");
	if (clauses.some((clause) => clause === "")) {
		throw new Error("attestation conditions contain an empty clause");
	}
	const canonical = (digits: string, max: number) => !/^0[0-9]/.test(digits) && Number(digits) <= max;
	for (const clause of clauses) {
		const kind = /^kind=(\d+)$/.exec(clause);
		if (kind) {
			if (!canonical(kind[1], 65535)) {
				throw new Error(`attestation condition is not canonical: ${clause}`);
			}
			continue;
		}
		const time = /^created_at([<>])(\d+)$/.exec(clause);
		if (time) {
			if (!canonical(time[2], 4294967295)) {
				throw new Error(`attestation condition is not canonical: ${clause}`);
			}
			continue;
		}
		throw new Error(`unsupported attestation condition: ${clause}`);
	}
}

/**
 * Mint an attestation: sign the preimage digest with the OWNER's secret key.
 * The agent's key is not needed and must differ from the owner's (a
 * self-attestation is invalid per NIP-OA). Throws on anything malformed, so a
 * typo fails at mint time, not at the first refused publish.
 */
export function mintOwnerAttestation(
	agentPubkeyHex: string,
	ownerSecretKeyHex: string,
	conditions = "",
): OwnerAttestation {
	const agent = agentPubkeyHex.toLowerCase();
	const secretHex = ownerSecretKeyHex.toLowerCase().replace(/^0x/, "");
	if (!HEX64.test(agent)) {
		throw new Error(`the agent pubkey is not 64 hex characters: ${agentPubkeyHex}`);
	}
	if (!HEX64.test(secretHex)) {
		throw new Error("the owner secret key is not 64 hex characters");
	}
	assertAttestationConditions(conditions);
	const owner = Buffer.from(schnorr.getPublicKey(Buffer.from(secretHex, "hex"))).toString("hex");
	if (owner === agent) {
		throw new Error("the agent and the owner are the same key — NIP-OA forbids self-attestation");
	}
	const sig = schnorr.sign(sha256(attestationPreimage(agent, conditions)), Buffer.from(secretHex, "hex"));
	return { owner, conditions, sig: Buffer.from(sig).toString("hex") };
}

/** The NIP-OA `auth` tag, ready to append to an event's tags. */
export function attestationAuthTag(att: OwnerAttestation): [string, string, string, string] {
	return ["auth", att.owner, att.conditions, att.sig];
}

/** Verify a minted attestation the way a verifier would: shape, conditions,
 * owner ≠ agent, and the Schnorr signature over the preimage digest. */
export function verifyOwnerAttestation(agentPubkeyHex: string, att: OwnerAttestation): boolean {
	if (!att || typeof att !== "object") {
		return false;
	}
	const agent = agentPubkeyHex.toLowerCase();
	if (!HEX64.test(agent) || !HEX64.test(att.owner) || !HEX128.test(att.sig)) {
		return false;
	}
	if (typeof att.conditions !== "string") {
		return false;
	}
	try {
		assertAttestationConditions(att.conditions);
	} catch {
		return false;
	}
	if (att.owner === agent) {
		return false;
	}
	return schnorr.verify(
		Buffer.from(att.sig, "hex"),
		sha256(attestationPreimage(agent, att.conditions)),
		Buffer.from(att.owner, "hex"),
	);
}
