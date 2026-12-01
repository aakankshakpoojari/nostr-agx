import { describe, expect, it, vi } from "vitest";
import type { BuzzClient, RelayOk } from "@nostr-agx/buzz";
import { publishProfile } from "./profile.js";

function harness() {
	const published: { kind: number; content: string; tags: string[][] }[] = [];
	const client = {
		publish: vi.fn(async (template: { kind: number; content: string; tags: string[][] }): Promise<RelayOk> => {
			published.push(template);
			return { eventId: "evt-1", ok: true, message: "", tags: [] };
		}),
	} as unknown as BuzzClient;
	return { client, published };
}

describe("publishProfile", () => {
	it("publishes a kind-0 profile with the given fields as JSON", async () => {
		const { client, published } = harness();
		const result = await publishProfile(client, { name: "Ollama Lead", about: "AGX agent" });
		expect(result.ok).toBe(true);
		expect(published).toHaveLength(1);
		expect(published[0]?.kind).toBe(0);
		expect(JSON.parse(published[0]?.content ?? "{}")).toEqual({
			name: "Ollama Lead",
			about: "AGX agent",
		});
	});

	it("omits empty fields instead of publishing blank labels", async () => {
		const { client, published } = harness();
		await publishProfile(client, { name: "", about: undefined });
		expect(JSON.parse(published[0]?.content ?? "{}")).toEqual({});
	});
});
