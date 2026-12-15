import { describe, expect, it } from "vitest";
import {
	assertAttestationConditions,
	attestationAuthTag,
	attestationPreimage,
	mintOwnerAttestation,
	verifyOwnerAttestation,
	type OwnerAttestation,
} from "./owner-attestation.js";

/**
 * The NIP-OA test vectors, verbatim from docs/nips/NIP-OA.md (the Buzz
 * checkout): owner_secret = …0001, agent_secret = …0002, the exact preimage,
 * digest and signature the NIP publishes. If these drift, the tag no longer
 * verifies against anything else that implements the NIP.
 */
const OWNER_SECRET = "0000000000000000000000000000000000000000000000000000000000000001";
const AGENT_PUBKEY = "c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5";
const OWNER_PUBKEY = "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
const CONDITIONS = "kind=1&created_at<1713957000";
const EXPECTED_PREIMAGE =
	"nostr:agent-auth:c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5:kind=1&created_at<1713957000";
const EXPECTED_SIG =
	"8b7df2575caf0a108374f8471722b233c53f9ff827a8b0f91861966c3b9dd5cb2e189eae9f49d72187674c2f5bd244145e10ff86c9f257ffe65a1ee5f108b369";
const EXPECTED_TAG = [
	"auth",
	"79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
	"kind=1&created_at<1713957000",
	EXPECTED_SIG,
];

describe("NIP-OA owner attestation", () => {
	it("derives the NIP's owner pubkey and preimage digest byte-for-byte", () => {
		const att = mintOwnerAttestation(AGENT_PUBKEY, OWNER_SECRET, CONDITIONS);
		expect(att.owner).toBe(OWNER_PUBKEY);
		expect(att.conditions).toBe(CONDITIONS);
		// The digest is fully specified by the NIP (the signature is not: BIP-340
		// signs with auxiliary randomness, so two valid mints differ). Prove the
		// scheme by verifying the NIP's OWN vector signature below.
		expect(attestationPreimage(AGENT_PUBKEY, CONDITIONS)).toBe(EXPECTED_PREIMAGE);
	});

	it("the NIP's own vector signature verifies against the derived owner", () => {
		const att: OwnerAttestation = { owner: OWNER_PUBKEY, conditions: CONDITIONS, sig: EXPECTED_SIG };
		expect(verifyOwnerAttestation(AGENT_PUBKEY, att)).toBe(true);
		expect(attestationAuthTag(att)).toEqual(EXPECTED_TAG);
	});

	it("the minted attestation verifies and is a reusable credential", () => {
		const att = mintOwnerAttestation(AGENT_PUBKEY, OWNER_SECRET, CONDITIONS);
		expect(verifyOwnerAttestation(AGENT_PUBKEY, att)).toBe(true);
		expect(attestationAuthTag(att)).toEqual(["auth", OWNER_PUBKEY, CONDITIONS, att.sig]);
		// verifying again changes nothing: the tag is reusable across events
		expect(verifyOwnerAttestation(AGENT_PUBKEY, att)).toBe(true);
	});

	it("rejects verification under a different agent key", () => {
		const att = mintOwnerAttestation(AGENT_PUBKEY, OWNER_SECRET, CONDITIONS);
		const otherAgent = "c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee4";
		expect(verifyOwnerAttestation(otherAgent, att)).toBe(false);
	});

	it("refuses self-attestation (owner === agent)", () => {
		const ownerKey = OWNER_PUBKEY;
		// mint with the agent pubkey equal to the owner's derived key
		expect(() => mintOwnerAttestation(ownerKey, OWNER_SECRET, "")).toThrow(/self-attestation/);
	});

	it("rejects malformed conditions at mint time", () => {
		for (const bad of ["kind=1&", "kind=01", " kind=1", "kind=1 ", "created_at=1", "kind=&&"]) {
			expect(() => assertAttestationConditions(bad), `conditions: ${bad}`).toThrow();
		}
		expect(() => mintOwnerAttestation(AGENT_PUBKEY, OWNER_SECRET, "kind=1&")).toThrow(/conditions/);
	});

	it("accepts the empty conditions string (no additional constraints)", () => {
		const att = mintOwnerAttestation(AGENT_PUBKEY, OWNER_SECRET, "");
		expect(verifyOwnerAttestation(AGENT_PUBKEY, att)).toBe(true);
		expect(att.conditions).toBe("");
	});

	it("rejects garbage shapes on verification", () => {
		const att = mintOwnerAttestation(AGENT_PUBKEY, OWNER_SECRET, CONDITIONS);
		expect(verifyOwnerAttestation(AGENT_PUBKEY, { ...att, owner: "not-hex" })).toBe(false);
		expect(verifyOwnerAttestation(AGENT_PUBKEY, { ...att, sig: `${att.sig}zz` })).toBe(false);
		expect(verifyOwnerAttestation(AGENT_PUBKEY, { ...att, conditions: "kind=1&" })).toBe(false);
		expect(verifyOwnerAttestation(AGENT_PUBKEY, null as never)).toBe(false);
	});
});
