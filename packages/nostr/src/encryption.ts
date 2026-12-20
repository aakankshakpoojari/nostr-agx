/**
 * Which encryption scheme a sender uses to reach a peer.
 *
 * An Agent Card lists, in `encryption`, the schemes its agent can receive. A
 * sender picks from that list and from its own, and these few functions are the
 * whole decision, kept free of relays, signers and clocks so it can be tested
 * on its own. See "Encryption negotiation" in SPEC.md.
 */

/**
 * The schemes this build can SEND with, in the order it prefers them: the
 * strongest first. A scheme goes in this list only once the sender can really
 * use it, and one that is stronger than another goes in front of it.
 *
 * PROVISIONAL: a fixed constant in code, with no per-profile setting. A later
 * story adds a stronger scheme in front of `nip44`.
 */
export const SUPPORTED_ENCRYPTION: readonly string[] = Object.freeze(["nip44"]);

/**
 * What a card with no `encryption` field is read as. Every agent from before
 * negotiation existed sent and received `nip44` only, so that is what silence
 * means.
 */
export const LEGACY_ENCRYPTION: readonly string[] = Object.freeze(["nip44"]);

/**
 * The peer lists no scheme this sender can send with, so nothing was sent.
 *
 * A typed error, like {@link AgxPayloadTooLargeError}: `NostrTransport` catches
 * it and returns `ok: false`, and callers that negotiate for themselves can
 * tell it from any other failure by its type.
 *
 * The message is fixed text plus this sender's OWN supported list. It never
 * includes what the peer's card said, because anyone can publish a card and the
 * text of an error ends up on a terminal, in a log, or in front of a model.
 * It is deliberately not an `AgxPublicError`: nothing here is meant to be sent
 * on to a requester.
 */
export class AgxNoCommonEncryptionError extends Error {
	constructor(supported: readonly string[] = SUPPORTED_ENCRYPTION) {
		super(
			`No common encryption scheme: this peer's Agent Card lists none that this agent can send (it sends: ${supported.join(", ") || "none"}). Nothing was sent.`,
		);
		this.name = "AgxNoCommonEncryptionError";
	}
}

/**
 * Pick the scheme to send with: the first one in OUR preference order that the
 * peer also lists. The peer's own order does not matter, and a scheme further
 * down our list is never chosen while one above it is common, so a peer that
 * lists both a stronger and a weaker scheme always gets the stronger.
 *
 * `peerList` is the card's `encryption` list, or `undefined` for a card with no
 * such field (or no card at all), which reads as {@link LEGACY_ENCRYPTION}.
 * Throws {@link AgxNoCommonEncryptionError} when nothing is in common, and
 * never falls back to a scheme the peer did not list: an empty list means the
 * peer lists nothing, not "anything".
 */
export function chooseEncryption(
	peerList: readonly string[] | undefined,
	ours: readonly string[] = SUPPORTED_ENCRYPTION,
): string {
	const theirs = new Set(peerList ?? LEGACY_ENCRYPTION);
	const common = ours.find((scheme) => theirs.has(scheme));
	if (common === undefined) {
		throw new AgxNoCommonEncryptionError(ours);
	}
	return common;
}

/**
 * Whether {@link chooseEncryption} would find a scheme for this peer, as a
 * yes/no: `false` means a send to it would be refused. The same reading of
 * `peerList` (`undefined` is legacy `nip44`, an empty list lists nothing).
 */
export function hasCommonEncryption(
	peerList: readonly string[] | undefined,
	ours: readonly string[] = SUPPORTED_ENCRYPTION,
): boolean {
	const theirs = new Set(peerList ?? LEGACY_ENCRYPTION);
	return ours.some((scheme) => theirs.has(scheme));
}
