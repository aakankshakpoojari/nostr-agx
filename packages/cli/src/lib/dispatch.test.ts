import { describe, expect, it, vi } from "vitest";
import type { Event } from "nostr-tools";
import { pickPeer, scanAgentCards, type DispatchCandidate } from "./dispatch.js";

// scanAgentCards is a thin scan over `fetchByFilterWithStatus`; the parsing and
// the relay plumbing live in @nostr-agx/nostr. What THIS module owns is the
// candidate shaping and the pick.
vi.mock("@nostr-agx/nostr", async (importOriginal) => ({
	CARD_KIND: 11337,
	toNpub: (pubkey: string) => `npub1${pubkey.slice(0, 8)}`,
	fetchByFilterWithStatus: vi.fn(),
	parsePeerCard: vi.fn(),
	hasCommonEncryption: (await importOriginal<typeof import("@nostr-agx/nostr")>())
		.hasCommonEncryption,
}));

const { fetchByFilterWithStatus, parsePeerCard } = vi.mocked(
	await import("@nostr-agx/nostr"),
);

function cardEvent(pubkey: string, content: unknown): { event: Record<string, unknown>; card: unknown } {
	return {
		event: { id: pubkey.slice(0, 8), pubkey, kind: 11337, created_at: 1, content: JSON.stringify(content) },
		card: { displayName: "agent", capabilities: (content as { capabilities?: string[] }).capabilities ?? [], nip05: (content as { nip05?: string }).nip05 ?? null },
	};
}

describe("scanAgentCards", () => {
	it("passes the WebSocket implementation through to the relay query", async () => {
		fetchByFilterWithStatus.mockResolvedValue({ events: [], answered: 1 });
		parsePeerCard.mockReturnValue(null);
		const ws = vi.fn() as unknown as (url: string) => WebSocket;
		await scanAgentCards({ relays: ["ws://r"], ws });
		expect(fetchByFilterWithStatus).toHaveBeenCalledWith(
			expect.objectContaining({ ws }),
		);
	});

	it("dedupes per pubkey, keeps verified parses only, and reports reachability", async () => {
		const a = cardEvent("a".repeat(64), { capabilities: ["invoice.audit"] });
		const b = cardEvent("b".repeat(64), { capabilities: ["invoice.audit"], nip05: "auditor@example.com" });
		fetchByFilterWithStatus.mockResolvedValue({
			events: [a.event, { ...a.event, id: "dup" }, b.event] as unknown as Event[],
			answered: 2,
		});
		parsePeerCard.mockImplementation((event: unknown) =>
			(event as { id: string }).id === "dup" ? null : (event as typeof a.event) === a.event ? (a.card as never) : (b.card as never),
		);
		const scan = await scanAgentCards({ relays: ["ws://r"] });
		expect(scan.reachable).toBe(true);
		expect(scan.candidates.map((c) => c.pubkey)).toEqual(["a".repeat(64), "b".repeat(64)]);
	});

	it("a scan where no relay answered says UNKNOWN, not empty", async () => {
		fetchByFilterWithStatus.mockResolvedValue({ events: [], answered: 0 });
		const scan = await scanAgentCards({ relays: ["ws://r"] });
		expect(scan.reachable).toBe(false);
		expect(scan.candidates).toEqual([]);
	});
});

describe("pickPeer", () => {
	const auditor = (pubkey: string, nip05: string | null = null): DispatchCandidate => ({
		pubkey,
		npub: `npub1${pubkey.slice(0, 8)}`,
		nip05,
		capabilities: ["invoice.audit"],
	});

	it("filters by capability and the allowlist, then prefers a claimed NIP-05", () => {
		const candidates = [
			auditor("c".repeat(64), "c@example.com"),
			auditor("a".repeat(64)),
			auditor("b".repeat(64)),
			{ ...auditor("d".repeat(64)), capabilities: ["other"] },
		];
		const allowed = (pubkey: string) => pubkey[0] !== "c";
		const picked = pickPeer(candidates, "invoice.audit", { allowed });
		expect(picked?.pubkey).toBe("a".repeat(64)); // c is allowlisted out; a beats b deterministically
	});

	it("returns null when nothing serves the capability", () => {
		expect(pickPeer([auditor("a".repeat(64))], "nope")).toBeNull();
		expect(pickPeer([], "invoice.audit")).toBeNull();
	});
});

describe("scanAgentCards: the card's encryption list", () => {
	it("carries the list onto the candidate, and leaves it off a card with none", async () => {
		const a = { id: "a", pubkey: "a".repeat(64), kind: 11337, created_at: 1, content: "{}" };
		const b = { id: "b", pubkey: "b".repeat(64), kind: 11337, created_at: 1, content: "{}" };
		fetchByFilterWithStatus.mockResolvedValue({
			events: [a, b] as unknown as Event[],
			answered: 1,
		});
		parsePeerCard.mockImplementation((event: unknown) =>
			(event as { id: string }).id === "a"
				? ({ displayName: null, capabilities: ["invoice.audit"], nip05: null, encryption: ["only-a-future-scheme"] } as never)
				: ({ displayName: null, capabilities: ["invoice.audit"], nip05: null } as never),
		);
		const scan = await scanAgentCards({ relays: ["ws://r"] });
		expect(scan.candidates[0]?.encryption).toEqual(["only-a-future-scheme"]);
		expect(scan.candidates[1]).not.toHaveProperty("encryption");
	});
});

describe("pickPeer: a peer this agent cannot send to", () => {
	const auditor = (
		pubkey: string,
		extra: Partial<DispatchCandidate> = {},
	): DispatchCandidate => ({
		pubkey,
		npub: `npub1${pubkey.slice(0, 8)}`,
		nip05: null,
		capabilities: ["invoice.audit"],
		...extra,
	});

	it("is skipped for a later peer that serves the same capability", () => {
		const candidates = [
			auditor("a".repeat(64), { encryption: ["only-a-future-scheme"] }),
			auditor("b".repeat(64), { encryption: ["nip44"] }),
		];
		expect(pickPeer(candidates, "invoice.audit")?.pubkey).toBe("b".repeat(64));
	});

	it("is skipped even when it claims a NIP-05", () => {
		const candidates = [
			auditor("a".repeat(64), { nip05: "a@example.com", encryption: [] }),
			auditor("b".repeat(64)),
		];
		expect(pickPeer(candidates, "invoice.audit")?.pubkey).toBe("b".repeat(64));
	});

	it("a peer with no list reads as legacy `nip44` and is picked", () => {
		expect(pickPeer([auditor("a".repeat(64))], "invoice.audit")?.pubkey).toBe(
			"a".repeat(64),
		);
	});

	it("a peer that lists `nip44` among others is picked", () => {
		const candidates = [auditor("a".repeat(64), { encryption: ["only-a-future-scheme", "nip44"] })];
		expect(pickPeer(candidates, "invoice.audit")?.pubkey).toBe("a".repeat(64));
	});

	it("nothing is picked when no peer serving the capability can be sent to", () => {
		const candidates = [
			auditor("a".repeat(64), { encryption: [] }),
			auditor("b".repeat(64), { encryption: ["only-a-future-scheme"] }),
		];
		expect(pickPeer(candidates, "invoice.audit")).toBeNull();
	});
});
