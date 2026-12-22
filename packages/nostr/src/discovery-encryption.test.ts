import type { Event } from "nostr-tools";
import { describe, expect, it } from "vitest";
import { buildCard, parsePeerCard } from "./discovery";
import { AgxNoCommonEncryptionError, chooseEncryption } from "./encryption";
import { CARD_KIND } from "./kinds";

// NOS-30: a sender can only choose a scheme from the peer's card if reading the
// card hands back the `encryption` list. The card is attacker-controlled JSON,
// so the list is bounded, and a bad list must never make the rest of the card
// (capabilities, org, nip05) unreadable: legacy fields are parsed independently.

const PUBKEY = "a".repeat(64);

function cardEvent(content: unknown): Event {
	return {
		id: "card",
		pubkey: PUBKEY,
		kind: CARD_KIND,
		created_at: 1000,
		tags: [],
		content: typeof content === "string" ? content : JSON.stringify(content),
		sig: "s",
	} as Event;
}

const BASE = {
	org: "Acme",
	nip05: "acme@example.com",
	capabilities: ["invoice.review"],
};

describe("parsePeerCard: the encryption list", () => {
	it("leaves `encryption` off a card that has no such field, so it reads as legacy", () => {
		const card = parsePeerCard(cardEvent(BASE));
		expect(card).toEqual({
			displayName: "Acme",
			capabilities: ["invoice.review"],
			nip05: "acme@example.com",
		});
		expect(card).not.toHaveProperty("encryption");
	});

	it("leaves it off a card that says `encryption: null`", () => {
		const card = parsePeerCard(cardEvent({ ...BASE, encryption: null }));
		expect(card).not.toBeNull();
		expect(card).not.toHaveProperty("encryption");
	});

	it("returns the list a card advertises, in the order it is written", () => {
		const card = parsePeerCard(
			cardEvent({ ...BASE, encryption: ["nip44+future", "nip44"] }),
		);
		expect(card?.encryption).toEqual(["nip44+future", "nip44"]);
	});

	it("returns an empty list as empty, which is not the same as no field", () => {
		const card = parsePeerCard(cardEvent({ ...BASE, encryption: [] }));
		expect(card).toHaveProperty("encryption", []);
	});

	it("reads the list a default-built card publishes", () => {
		const published = buildCard({
			org: "Acme",
			pubkey: PUBKEY,
			relays: ["wss://r.example"],
			capabilities: ["invoice.review"],
			payloadTypes: ["application/json"],
		});
		expect(parsePeerCard(cardEvent(published))?.encryption).toEqual(["nip44"]);
	});

	it("keeps a list at the bounds: 16 schemes of 64 characters", () => {
		const list = Array.from({ length: 16 }, (_, i) =>
			`${i}`.padEnd(64, "x"),
		);
		expect(parsePeerCard(cardEvent({ ...BASE, encryption: list }))?.encryption).toEqual(
			list,
		);
	});
});

describe("parsePeerCard: an unreadable encryption list", () => {
	const unreadable: [string, unknown][] = [
		["a bare string", "nip44"],
		["a number", 44],
		["an object", { nip44: true }],
	];

	for (const [name, value] of unreadable) {
		it(`keeps the rest of the card and reads ${name} as listing nothing`, () => {
			const card = parsePeerCard(cardEvent({ ...BASE, encryption: value }));
			// The legacy fields are still there...
			expect(card).toMatchObject({
				displayName: "Acme",
				capabilities: ["invoice.review"],
				nip05: "acme@example.com",
			});
			// ...and the sender is told the peer lists no scheme it can use, rather
			// than being left to assume the legacy default for text it cannot read.
			expect(card).toHaveProperty("encryption", []);
		});
	}
});

describe("parsePeerCard: a list with bad entries in it", () => {
	// A bad entry is dropped on its own; the good entries next to it are kept, so
	// one entry this version cannot read never turns a list into "lists nothing".
	const sixteen = Array.from({ length: 16 }, (_, i) => `s${i}`);
	const withBadEntries: [string, unknown[], string[]][] = [
		["a list with a non-string in it", ["nip44", 7], ["nip44"]],
		["a list with a null in it", ["nip44", null], ["nip44"]],
		["a list with a scheme over 64 characters", ["x".repeat(65), "nip44"], ["nip44"]],
		[
			"a list with more than 16 schemes",
			Array.from({ length: 17 }, (_, i) => `s${i}`),
			sixteen,
		],
	];

	for (const [name, value, kept] of withBadEntries) {
		it(`keeps the rest of the card and the readable entries of ${name}`, () => {
			const card = parsePeerCard(cardEvent({ ...BASE, encryption: value }));
			expect(card).toMatchObject({
				displayName: "Acme",
				capabilities: ["invoice.review"],
				nip05: "acme@example.com",
			});
			expect(card).toHaveProperty("encryption", kept);
		});
	}

	it("drops every kind of bad entry and keeps the good ones in the card's order", () => {
		const card = parsePeerCard(
			cardEvent({
				...BASE,
				encryption: [{ nip44: true }, "a", 7, null, "x".repeat(65), ["nip44"], "b", true],
			}),
		);
		expect(card?.encryption).toEqual(["a", "b"]);
	});

	it("reads a list of only bad entries as listing nothing", () => {
		const card = parsePeerCard(cardEvent({ ...BASE, encryption: [7, null, {}] }));
		expect(card).toHaveProperty("encryption", []);
	});

	it("keeps the first 16 READABLE entries: bad ones do not use up the 16", () => {
		const list: unknown[] = [7, null, "x".repeat(65), ...Array.from({ length: 20 }, (_, i) => `s${i}`)];
		const card = parsePeerCard(cardEvent({ ...BASE, encryption: list }));
		expect(card?.encryption).toEqual(sixteen);
	});

	it("still sends `nip44` to a card with one bad entry next to `nip44`", () => {
		const card = parsePeerCard(
			cardEvent({ ...BASE, encryption: [{ future: "object-entry" }, "nip44"] }),
		);
		expect(chooseEncryption(card?.encryption)).toBe("nip44");
	});

	it("still sends `nip44` to a 17-entry list that has `nip44` among the first 16", () => {
		const list = Array.from({ length: 17 }, (_, i) => (i === 4 ? "nip44" : `s${i}`));
		const card = parsePeerCard(cardEvent({ ...BASE, encryption: list }));
		expect(chooseEncryption(card?.encryption)).toBe("nip44");
	});

	it("still refuses a card whose list is not an array", () => {
		const card = parsePeerCard(cardEvent({ ...BASE, encryption: "nip44" }));
		expect(() => chooseEncryption(card?.encryption)).toThrow(
			AgxNoCommonEncryptionError,
		);
	});
});
