import { describe, expect, it, vi } from "vitest";
import type { Event } from "nostr-tools";
import { pickPeer, scanAgentCards, type DispatchCandidate } from "./dispatch.js";

// scanAgentCards is a thin scan over `fetchByFilterWithStatus`; the parsing and
// the relay plumbing live in @nostr-agx/nostr. What THIS module owns is the
// candidate shaping and the pick.
vi.mock("@nostr-agx/nostr", () => ({
	CARD_KIND: 11337,
	toNpub: (pubkey: string) => `npub1${pubkey.slice(0, 8)}`,
	fetchByFilterWithStatus: vi.fn(),
	parsePeerCard: vi.fn(),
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
