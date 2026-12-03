import { z } from "zod";
import { createApiClient, type ApiTarget, toCliError } from "../api.js";
import { AgxCliError, EXIT } from "../errors.js";
import { TAILNETS_MINT_SCOPE } from "../device-flow.js";
import { rememberSecret } from "../secrets.js";

/**
 * Minting an Ellaworx tailnet credential with the key `agx login` stored
 * (LOGIN-CONTRACT.md §1.11; Ellaworx epics EL-461, EL-464, EL-465), so
 * `agx tailscale enable --ellaworx` never needs a client secret copied by
 * hand.
 *
 * Two procedures, both covered by the `tailnets:mint` scope and called with
 * the credential's own origin only: `tailnets.list` shows the organization's
 * tailnet assignments, `tailnetCredentials.create` provisions an OAuth client
 * for one. The client secret in the answer is a bearer secret: it is
 * remembered for output redaction here, stored `0600` by the caller, and
 * never printed or logged.
 */

export { TAILNETS_MINT_SCOPE };

export interface EllaworxTailnet {
	/** The assignment's id. */
	id: string;
	/** Display name of the assignment. */
	name: string;
	/** The Tailscale tailnet identifier to send back when minting. */
	tailnet: string;
}

const tailnetsSchema = z.array(
	z.object({
		id: z.string().min(1),
		name: z.string().min(1),
		tailnet: z.string().min(1),
	}),
);

export interface EllaworxTailnetCredential {
	/** The server names auto-provisioned credentials `agx:<host label>`. */
	name: string | null;
	clientId: string;
	clientSecret: string;
	/** The OAuth token endpoint to join the tailnet with. */
	tokenUrl: string;
	/** How the secret is presented to `tokenUrl`; absent keeps what the
	 * profile already had. */
	tokenAuth?: "basic" | "post";
	tailnet: string;
	/** Where an access token from `tokenUrl` is exchanged for a key; `null`
	 * keeps the SDK's default (Tailscale's API). */
	apiBaseUrl: string | null;
}

const credentialSchema = z.object({
	name: z.string().min(1).nullable().optional(),
	clientId: z.string().min(1),
	clientSecret: z.string().min(1),
	tokenUrl: z.string().min(1),
	tokenAuth: z.enum(["basic", "post"]).optional(),
	tailnet: z.string().min(1),
	apiBaseUrl: z.string().min(1).nullable().optional(),
});

/** The server's refusal wrapped so the remedy is a re-login, not a key from
 * Settings: the mint scope comes only with `agx login` (LOGIN-CONTRACT.md
 * §1.11). */
function ellaworxError(
	error: unknown,
	context: string,
	baseUrl: string,
): AgxCliError {
	const mapped = toCliError(error, context, baseUrl);
	const code = (error as { data?: { code?: unknown } })?.data?.code;
	if (code === "INSUFFICIENT_SCOPE") {
		return new AgxCliError(
			`${context}: the stored login key does not have the \`${TAILNETS_MINT_SCOPE}\` scope, so it cannot mint a tailnet credential.`,
			{
				exitCode: mapped.exitCode,
				remediation:
					"Log in again for a key with the mint scope:\n    agx login --force",
			},
		);
	}
	return mapped;
}

function badShape(context: string): AgxCliError {
	return new AgxCliError(
		`${context}: the server's answer has missing or unexpected fields; nothing was stored.`,
		{ exitCode: EXIT.remote },
	);
}

/** `tailnets.list` (LOGIN-CONTRACT.md §1.11): the tailnet assignments of the
 * key's organization, possibly none. */
export async function listEllaworxTailnets(
	target: ApiTarget,
	options?: { timeoutMs?: number },
): Promise<EllaworxTailnet[]> {
	let raw: unknown;
	try {
		const client = createApiClient(target, options);
		raw = await client.tailnets.list({});
	} catch (error) {
		throw ellaworxError(error, "tailnets.list", target.baseUrl);
	}
	const parsed = tailnetsSchema.safeParse(raw);
	if (!parsed.success) {
		throw badShape("tailnets.list");
	}
	return parsed.data;
}

/** `tailnetCredentials.create` (LOGIN-CONTRACT.md §1.11): provision an OAuth
 * client for one of the organization's tailnet assignments. The client
 * secret is remembered for redaction before this returns. */
export async function createEllaworxTailnetCredential(
	target: ApiTarget,
	input: { tailnet: string; hostLabel: string },
	options?: { timeoutMs?: number },
): Promise<EllaworxTailnetCredential> {
	let raw: unknown;
	try {
		const client = createApiClient(target, options);
		raw = await client.tailnetCredentials.create({
			tailnet: input.tailnet,
			hostLabel: input.hostLabel,
		});
	} catch (error) {
		throw ellaworxError(
			error,
			"tailnetCredentials.create",
			target.baseUrl,
		);
	}
	const parsed = credentialSchema.safeParse(raw);
	if (!parsed.success) {
		throw badShape("tailnetCredentials.create");
	}
	rememberSecret(parsed.data.clientSecret);
	return {
		name: parsed.data.name ?? null,
		clientId: parsed.data.clientId,
		clientSecret: parsed.data.clientSecret,
		tokenUrl: parsed.data.tokenUrl,
		tokenAuth: parsed.data.tokenAuth,
		tailnet: parsed.data.tailnet,
		apiBaseUrl: parsed.data.apiBaseUrl ?? null,
	};
}
