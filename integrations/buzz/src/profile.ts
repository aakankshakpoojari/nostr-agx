import type { BuzzClient } from "./client.js";

/**
 * Publish the agent's NIP-01 profile (kind 0) on the room relay. Humans watch
 * the room in a client that resolves identities from profiles — without one,
 * a viewer sees a bare key prefix where a name should be. `name` is the
 * display label (an org, a role, a person), `about` the one-line description.
 * Kind 0 is replaceable: the newest signed profile wins.
 */
export interface PublishProfileParams {
	name?: string;
	about?: string;
	picture?: string;
	nip05?: string;
}

export async function publishProfile(
	client: BuzzClient,
	params: PublishProfileParams,
): Promise<{ ok: boolean; eventId: string; message: string }> {
	const content: Record<string, string> = {};
	for (const field of ["name", "about", "picture", "nip05"] as const) {
		const value = params[field];
		if (value !== undefined && value !== "") {
			content[field] = value;
		}
	}
	const template = {
		kind: 0,
		created_at: Math.floor(Date.now() / 1000),
		tags: [] as string[][],
		content: JSON.stringify(content),
	};
	const ok = await client.publish(template);
	return { ok: ok.ok, eventId: ok.eventId, message: ok.message };
}
