import { hostname } from "node:os";
import {
	effectiveProfile,
	getProfile,
	resolveProfileName,
	updateProfile,
} from "../lib/config.js";
import { getCredential } from "../lib/credentials.js";
import { authError, configError, remoteError, usageError } from "../lib/errors.js";
import { heading, info, isJsonMode, json, kv, notice } from "../lib/output.js";
import { readPromptLine, readSecretLine, stdinIsTTY } from "../lib/stdin.js";
import {
	displayTailscaleProxyUrl,
	forgetTailscaleSecret,
	saveTailscaleSecret,
	startTailscaleForProfile,
	tailscaleStatusForProfile,
	type TailscaleStatusInfo,
	validateControlUrl,
} from "../lib/tailscale/index.js";
import {
	createEllaworxTailnetCredential,
	type EllaworxTailnet,
	listEllaworxTailnets,
	TAILNETS_MINT_SCOPE,
} from "../lib/tailscale/ellaworx.js";

/**
 * `agx tailscale`: opt in to routing relay WebSockets through a bundled tsnet
 * node. No `tailscale` command is installed or required. The SDK starts the
 * node and returns a loopback SOCKS5 URL that `NostrTransport` uses as
 * `relayProxy`, so NIP-AGX traffic stays ordinary Nostr over a private path.
 */

export interface TailscaleEnableOptions {
	profile?: string;
	authKey?: string;
	authKeyStdin?: boolean;
	oauthUrl?: string;
	oauthClientId?: string;
	oauthClientSecret?: string;
	oauthClientSecretStdin?: boolean;
	oauthScope?: string;
	oauthTailnet?: string;
	oauthTokenAuth?: string;
	oauthApiBaseUrl?: string;
	/** `--ellaworx`: mint an OAuth client for the organization's Ellaworx
	 * tailnet with the stored login key (LOGIN-CONTRACT.md §1.11). */
	ellaworx?: boolean;
	/** `--tailnet <name>`: which Ellaworx tailnet assignment to mint for
	 * (name, id or tailnet identifier). `--ellaworx` only. */
	tailnet?: string;
	tag?: string[];
	hostname?: string;
	stateDir?: string;
	/** `--control-url <url>`: control server URL for a Headscale (or other
	 * non-Tailscale) tailnet. Empty string clears the stored value. */
	controlUrl?: string;
	/** Commander turns `--no-up` into `up: false`. */
	up?: boolean;
	verbose?: boolean;
}

export interface TailscaleUpOptions {
	profile?: string;
	authKey?: string;
	authKeyStdin?: boolean;
	hostname?: string;
	stateDir?: string;
	verbose?: boolean;
}

export interface TailscaleStatusOptions {
	profile?: string;
}

export interface TailscaleDisableOptions {
	profile?: string;
	forget?: boolean;
}

function tokenAuthOf(value: string | undefined): "basic" | "post" | undefined {
	if (value === undefined) {
		return undefined;
	}
	if (value !== "basic" && value !== "post") {
		throw usageError(
			`--oauth-token-auth must be basic or post, not "${value}".`,
		);
	}
	return value;
}

async function secretOption(
	value: string | undefined,
	stdinFlag: boolean | undefined,
	readPipedStdin: boolean,
	what: string,
): Promise<string | undefined> {
	if (value !== undefined && stdinFlag) {
		throw usageError(`Pass the ${what} either as an option or on stdin, not both.`);
	}
	if (stdinFlag || (readPipedStdin && value === undefined && !stdinIsTTY())) {
		return await readSecretLine(what);
	}
	return value;
}

function oauthRouteRequested(options: TailscaleEnableOptions): boolean {
	return Boolean(
		options.oauthUrl ||
			options.oauthClientId ||
			options.oauthScope ||
			options.oauthTailnet ||
			options.oauthTokenAuth ||
			options.oauthApiBaseUrl ||
			options.oauthClientSecret !== undefined ||
			options.oauthClientSecretStdin ||
			options.ellaworx ||
			(options.tag && options.tag.length > 0),
	);
}

/**
 * The auth routes of `agx tailscale enable` are mutually exclusive: an auth
 * key, manual OAuth flags, or `--ellaworx` (which mints the OAuth client
 * itself). `--tailnet` belongs to the Ellaworx route only.
 */
function assertEnableRoute(options: TailscaleEnableOptions): void {
	if (options.tailnet !== undefined && !options.ellaworx) {
		throw usageError(
			"--tailnet only applies to --ellaworx, which picks the tailnet to mint a credential for.",
			"For the manual OAuth route:  agx tailscale enable --oauth-url <url> --oauth-tailnet <tailnet>",
		);
	}
	if (!options.ellaworx) {
		return;
	}
	// An Ellaworx tailnet is a Tailscale tailnet: its broker mints keys for
	// Tailscale's own control plane, so another control server cannot apply.
	// `--control-url ""` (reset to the default) is what --ellaworx does anyway.
	if (options.controlUrl) {
		throw usageError(
			"--control-url does not apply to --ellaworx: an Ellaworx tailnet joins through Tailscale's own control plane.",
			"agx tailscale enable --ellaworx   (drop --control-url)",
		);
	}
	if (options.authKey !== undefined || options.authKeyStdin) {
		throw usageError(
			"Choose one Tailscale auth route: --ellaworx, or an auth key. Not both.",
			"agx tailscale enable --ellaworx   (or: agx tailscale enable --auth-key-stdin)",
		);
	}
	if (
		options.oauthUrl !== undefined ||
		options.oauthClientId !== undefined ||
		options.oauthClientSecret !== undefined ||
		options.oauthClientSecretStdin ||
		options.oauthScope !== undefined ||
		options.oauthTailnet !== undefined ||
		options.oauthTokenAuth !== undefined ||
		options.oauthApiBaseUrl !== undefined ||
		(options.tag && options.tag.length > 0)
	) {
		const used = [
			...(options.oauthUrl !== undefined ? ["--oauth-url"] : []),
			...(options.oauthClientId !== undefined ? ["--oauth-client-id"] : []),
			...(options.oauthClientSecret !== undefined
				? ["--oauth-client-secret"]
				: []),
			...(options.oauthClientSecretStdin ? ["--oauth-client-secret-stdin"] : []),
			...(options.oauthScope !== undefined ? ["--oauth-scope"] : []),
			...(options.oauthTailnet !== undefined ? ["--oauth-tailnet"] : []),
			...(options.oauthTokenAuth !== undefined ? ["--oauth-token-auth"] : []),
			...(options.oauthApiBaseUrl !== undefined ? ["--oauth-api-base-url"] : []),
			...(options.tag && options.tag.length > 0 ? ["--tag"] : []),
		].join(" ");
		throw usageError(
			`Choose one Tailscale auth route: --ellaworx, or the manual OAuth flags (${used}). Not both.`,
			"--ellaworx mints the OAuth client for you; drop the manual flags, or drop --ellaworx.",
		);
	}
}

function tailnetLabel(tailnet: EllaworxTailnet): string {
	return `${tailnet.name} (${tailnet.tailnet})`;
}

function tailnetMatches(tailnet: EllaworxTailnet, asked: string): boolean {
	const wanted = asked.trim().toLowerCase();
	return (
		tailnet.tailnet.toLowerCase() === wanted ||
		tailnet.name.toLowerCase() === wanted ||
		tailnet.id.toLowerCase() === wanted
	);
}

/** Which assignment to mint for: `--tailnet` wins, one assignment is used
 * as-is, and with several on a terminal agx asks. Without a terminal (or
 * under `--json`, where a prompt would corrupt the output) the run stops
 * with the list and the `--tailnet` remedy. */
async function chooseTailnet(
	tailnets: EllaworxTailnet[],
	asked: string | undefined,
): Promise<EllaworxTailnet> {
	if (asked !== undefined) {
		const match = tailnets.find((tailnet) => tailnetMatches(tailnet, asked));
		if (!match) {
			throw remoteError(
				`No Ellaworx tailnet matches "${asked}".`,
				`Available: ${tailnets.map(tailnetLabel).join(", ")}\n  Then re-run:\n    agx tailscale enable --ellaworx --tailnet <name>`,
			);
		}
		return match;
	}
	if (tailnets.length === 1) {
		return tailnets[0] as EllaworxTailnet;
	}
	const available = tailnets.map(tailnetLabel).join(", ");
	if (!stdinIsTTY() || isJsonMode()) {
		throw remoteError(
			`This organization has ${tailnets.length} Ellaworx tailnets; pick one.`,
			`Available: ${available}\n  Or re-run with:\n    agx tailscale enable --ellaworx --tailnet <name>`,
		);
	}
	console.error(
		`\nThis organization has ${tailnets.length} Ellaworx tailnets. Which one should this profile join?`,
	);
	tailnets.forEach((tailnet, index) => {
		console.error(`  ${index + 1}. ${tailnetLabel(tailnet)}`);
	});
	const answer = await readPromptLine();
	const byNumber = /^(\d+)$/.exec(answer);
	const chosen = byNumber
		? tailnets[Number(byNumber[1]) - 1]
		: tailnets.find((tailnet) => tailnetMatches(tailnet, answer));
	if (!chosen) {
		throw usageError(
			`"${answer}" is not one of the tailnets listed. Nothing was stored.`,
			"Re-run the command and pick a number or name from the list.",
		);
	}
	return chosen;
}

/**
 * `agx tailscale enable --ellaworx`: mint an OAuth client for the
 * organization's tailnet with the stored login key (LOGIN-CONTRACT.md
 * §1.11), store it as this profile's OAuth configuration, and never print
 * the client secret. The login key must have the `tailnets:mint` scope,
 * which only a fresh `agx login` on a server that grants it carries.
 */
async function enableViaEllaworx(
	profileName: string,
	options: TailscaleEnableOptions,
): Promise<void> {
	// A config.json that cannot be read stops the command here, before anything
	// is minted. The copy that is changed is read later, under the lock.
	getProfile(profileName);
	const entry = getCredential(profileName);
	if (!entry) {
		throw authError(
			`Profile "${profileName}" has no stored login, and --ellaworx mints the tailnet credential with it.`,
			"agx login",
		);
	}
	const scopes = entry.scopes;
	if (scopes !== null && !scopes.includes(TAILNETS_MINT_SCOPE)) {
		throw authError(
			`The stored login for profile "${profileName}" does not have the \`${TAILNETS_MINT_SCOPE}\` scope (it has ${scopes.length > 0 ? scopes.join(", ") : "none"}).`,
			"Log in again for a key that can mint tailnet credentials:\n    agx login --force",
		);
	}

	// The key goes to the origin it was issued for, never to whatever the
	// profile currently points at.
	const target = { baseUrl: entry.apiBaseUrl, apiKey: entry.apiKey };
	const tailnets = await listEllaworxTailnets(target);
	if (tailnets.length === 0) {
		throw remoteError(
			`The organization${entry.organization ? ` "${entry.organization.slug}"` : ""} has no Ellaworx tailnet assigned.`,
			"An organization admin assigns one in the Ellaworx console; then re-run:\n    agx tailscale enable --ellaworx",
		);
	}
	const selected = await chooseTailnet(tailnets, options.tailnet);
	const credential = await createEllaworxTailnetCredential(target, {
		tailnet: selected.tailnet,
		hostLabel: hostname(),
	});

	let clearedControlUrl: string | null = null;
	const next = updateProfile(profileName, (profile) => {
		clearedControlUrl = profile.tailscale.controlUrl;
		return {
			tailscale: {
				...profile.tailscale,
				enabled: true,
				authMode: "oauth",
				hostname:
					options.hostname === undefined
						? profile.tailscale.hostname
						: options.hostname || null,
				stateDir:
					options.stateDir === undefined
						? profile.tailscale.stateDir
						: options.stateDir || null,
				ephemeral: profile.tailscale.ephemeral,
				// The minted credential is for Tailscale's control plane, so a control
				// server stored earlier (a Headscale, say) must not be kept: the node
				// would try to join it with the Ellaworx-minted key.
				controlUrl: null,
				oauth: {
					...profile.tailscale.oauth,
					tokenUrl: credential.tokenUrl,
					tokenAuth: credential.tokenAuth ?? profile.tailscale.oauth.tokenAuth,
					clientId: credential.clientId,
					tailnet: credential.tailnet,
					apiBaseUrl: credential.apiBaseUrl ?? profile.tailscale.oauth.apiBaseUrl,
				},
			},
		};
	});
	// The secret goes into profiles/<name>/tailscale.json (mode 0600), never
	// into config.json, and is never printed.
	saveTailscaleSecret(profileName, { oauthClientSecret: credential.clientSecret });

	const status = tailscaleStatusForProfile(profileName, next);
	heading("agx tailscale enable (Ellaworx)");
	kv("profile", profileName);
	kv("enabled", "yes (opt-in)");
	kv("auth", "OAuth service (minted by Ellaworx)");
	kv("tailnet", credential.tailnet);
	kv("client id", credential.clientId);
	if (credential.name) {
		kv("credential", credential.name);
	}
	kv("hostname", status.hostname);
	kv("state dir", stateDirDescription(status));
	kv("transport", "SOCKS5 relay proxy (bundled tsnet)");
	if (clearedControlUrl) {
		info(
			`Cleared the stored control server (${clearedControlUrl}): an Ellaworx tailnet joins through Tailscale's own control plane.`,
		);
	}

	if (options.up === false) {
		info("Not starting the proxy yet (--no-up). Run `agx tailscale up` to check it.");
		json({
			profile: profileName,
			enabled: true,
			authMode: "oauth",
			source: "ellaworx",
			tailnet: credential.tailnet,
			clientId: credential.clientId,
			credential: credential.name,
			hostname: status.hostname,
		});
		return;
	}

	// A short start/stop verifies the credentials and the bundled launcher.
	// Long-running commands start their own proxy through NostrTransport.
	const proxy = await startTailscaleForProfile(profileName, effectiveProfile(profileName));
	try {
		kv("relay proxy", displayTailscaleProxyUrl(proxy.url));
		info(
			"Verified and stopped the node. `agx serve` and `agx gateway` start their own proxy when Tailscale is enabled.",
		);
		json({
			profile: profileName,
			enabled: true,
			authMode: "oauth",
			source: "ellaworx",
			tailnet: credential.tailnet,
			clientId: credential.clientId,
			credential: credential.name,
			hostname: status.hostname,
			relayProxy: displayTailscaleProxyUrl(proxy.url),
		});
	} finally {
		await proxy.stop();
	}
}

function stateDirDescription(status: TailscaleStatusInfo): string {
	return status.stateDir ?? "fresh per run (under AGX_HOME)";
}

export async function tailscaleEnableCommand(
	options: TailscaleEnableOptions,
): Promise<void> {
	const profileName = resolveProfileName(options.profile);
	assertEnableRoute(options);
	if (options.ellaworx) {
		return await enableViaEllaworx(profileName, options);
	}
	if (
		(options.authKey !== undefined || options.authKeyStdin) &&
		oauthRouteRequested(options)
	) {
		throw usageError(
			"Choose one Tailscale auth route: an auth key, or OAuth. Not both.",
		);
	}
	// Only read the route that was asked for (or the one being piped in). Reading
	// both would consume the same stdin line twice.
	const oauthRequested = oauthRouteRequested(options);
	const authKey = oauthRequested
		? undefined
		: await secretOption(
				options.authKey,
				options.authKeyStdin,
				options.up !== false,
				"Tailscale auth key",
			);
	const oauthSecret = oauthRequested
		? await secretOption(
				options.oauthClientSecret,
				options.oauthClientSecretStdin,
				options.up !== false,
				"OAuth client secret",
			)
		: undefined;
	if (!oauthRequested && !authKey && options.up !== false) {
		const envKey = Boolean(
			process.env.AGX_TAILSCALE_AUTH_KEY?.trim() ||
				process.env.TS_AUTHKEY?.trim(),
		);
		if (!envKey) {
			throw usageError(
				"No Tailscale auth route was given.",
				"Pipe a key (printf %s \"$TS_AUTHKEY\" | agx tailscale enable --auth-key-stdin), configure OAuth, or store the configuration only with --no-up.",
			);
		}
	}
	if (options.authKey !== undefined && !options.authKeyStdin) {
		notice(
			"Passing the Tailscale auth key as an argument can leave it in shell history and process listings. Prefer --auth-key-stdin.",
		);
	}
	if (
		options.oauthClientSecret !== undefined &&
		!options.oauthClientSecretStdin
	) {
		notice(
			"Passing the OAuth client secret as an argument can leave it in shell history and process listings. Prefer --oauth-client-secret-stdin.",
		);
	}

	const tokenAuth = tokenAuthOf(options.oauthTokenAuth);
	const authMode: "key" | "oauth" = oauthRequested ? "oauth" : "key";
	// Refuse a bad control URL before anything is stored or started. An empty
	// value means "clear the stored one", so it needs no validation.
	if (options.controlUrl) {
		validateControlUrl(options.controlUrl, "--control-url");
	}

	const next = updateProfile(profileName, (profile) => ({
		tailscale: {
			...profile.tailscale,
			enabled: true,
			authMode,
			hostname:
				options.hostname === undefined
					? profile.tailscale.hostname
					: options.hostname || null,
			stateDir:
				options.stateDir === undefined
					? profile.tailscale.stateDir
					: options.stateDir || null,
			controlUrl:
				options.controlUrl === undefined
					? profile.tailscale.controlUrl
					: options.controlUrl || null,
			ephemeral: profile.tailscale.ephemeral,
			oauth: {
				...profile.tailscale.oauth,
				tokenUrl: options.oauthUrl ?? profile.tailscale.oauth.tokenUrl,
				tokenAuth: tokenAuth ?? profile.tailscale.oauth.tokenAuth,
				clientId:
					options.oauthClientId === undefined
						? profile.tailscale.oauth.clientId
						: options.oauthClientId || null,
				scope:
					options.oauthScope === undefined
						? profile.tailscale.oauth.scope
						: options.oauthScope || null,
				tailnet: options.oauthTailnet ?? profile.tailscale.oauth.tailnet,
				apiBaseUrl:
					options.oauthApiBaseUrl ?? profile.tailscale.oauth.apiBaseUrl,
				tags:
					options.tag && options.tag.length > 0
						? options.tag
						: profile.tailscale.oauth.tags,
			},
		},
	}));

	if (authKey || oauthSecret) {
		saveTailscaleSecret(profileName, {
			...(authKey ? { authKey } : {}),
			...(oauthSecret ? { oauthClientSecret: oauthSecret } : {}),
		});
	}

	const status = tailscaleStatusForProfile(profileName, next);
	heading("agx tailscale enable");
	kv("profile", profileName);
	kv("enabled", "yes (opt-in)");
	kv("auth", authMode === "oauth" ? "OAuth service" : "Tailscale auth key");
	kv("hostname", status.hostname);
	kv("state dir", stateDirDescription(status));
	kv("transport", "SOCKS5 relay proxy (bundled tsnet)");
	if (status.controlUrl) {
		kv("control server", status.controlUrl);
	}

	if (options.up === false) {
		info("Not starting the proxy yet (--no-up). Run `agx tailscale up` to check it.");
		json({
			profile: profileName,
			enabled: true,
			authMode,
			hostname: status.hostname,
			controlUrl: status.controlUrl,
		});
		return;
	}

	// A short start/stop verifies the credentials and the bundled launcher.
	// Long-running commands start their own proxy through NostrTransport.
	const proxy = await startTailscaleForProfile(profileName, effectiveProfile(profileName));
	try {
		kv("relay proxy", displayTailscaleProxyUrl(proxy.url));
		info(
			"Verified and stopped the node. `agx serve` and `agx gateway` start their own proxy when Tailscale is enabled.",
		);
		json({
			profile: profileName,
			enabled: true,
			authMode,
			hostname: status.hostname,
			controlUrl: status.controlUrl,
			relayProxy: displayTailscaleProxyUrl(proxy.url),
		});
	} finally {
		await proxy.stop();
	}
}

export async function tailscaleUpCommand(
	options: TailscaleUpOptions,
): Promise<void> {
	const profileName = resolveProfileName(options.profile);
	let profile = effectiveProfile(profileName);
	if (!profile.tailscale.enabled) {
		throw configError(
			`Profile "${profileName}" has not opted in to Tailscale.`,
			"agx tailscale enable --auth-key-stdin   (or: agx tailscale enable --oauth-url …)",
		);
	}
	const patch: Partial<typeof profile.tailscale> = {};
	if (options.hostname) {
		patch.hostname = options.hostname;
	}
	if (options.stateDir !== undefined) {
		patch.stateDir = options.stateDir || null;
	}
	if (Object.keys(patch).length > 0) {
		// Built from the profile read once the lock is held, so a change made while this waited is
		// kept. It is the effective profile (this run's environment overrides included), as it was
		// when the read was made before the lock.
		updateProfile(profileName, () => ({
			tailscale: { ...effectiveProfile(profileName).tailscale, ...patch },
		}));
		profile = effectiveProfile(profileName);
	}
	const authKey = await secretOption(
		options.authKey,
		options.authKeyStdin,
		false,
		"Tailscale auth key",
	);
	if (authKey) {
		notice(
			"This one-off key is not stored. Use `agx tailscale enable --auth-key-stdin` to keep it for later.",
		);
	}

	const proxy = await startTailscaleForProfile(profileName, profile, { authKey });
	try {
		const status = tailscaleStatusForProfile(profileName, profile);
		heading("agx tailscale up");
		kv("profile", profileName);
		kv("hostname", status.hostname);
		kv("state dir", stateDirDescription(status));
		kv("control", status.controlUrl ?? "Tailscale (default)");
		kv("relay proxy", displayTailscaleProxyUrl(proxy.url));
		info(
			"Verified and stopped the node. Long-running commands start their own proxy when Tailscale is enabled.",
		);
		json({
			profile: profileName,
			hostname: status.hostname,
			controlUrl: status.controlUrl,
			relayProxy: displayTailscaleProxyUrl(proxy.url),
		});
	} finally {
		await proxy.stop();
	}
}

export async function tailscaleStatusCommand(
	options: TailscaleStatusOptions,
): Promise<void> {
	const profileName = resolveProfileName(options.profile);
	const profile = effectiveProfile(profileName);
	const status = tailscaleStatusForProfile(profileName, profile);
	json({ profile: profileName, ...status });
	heading("agx tailscale status");
	kv("profile", profileName);
	kv("opted in", status.enabled ? "yes" : "no");
	kv("auth", status.authMode === "oauth" ? "OAuth service" : "auth key");
	kv("auth ready", status.authReady ? "yes" : "no");
	kv("hostname", status.hostname);
	kv("state dir", stateDirDescription(status));
	kv("ephemeral nodes", status.ephemeral ? "yes" : "no");
	kv("control", status.controlUrl ?? "Tailscale (default)");
	kv("transport", "SOCKS5 relay proxy (bundled tsnet)");
	if (!status.enabled) {
		info("Tailscale is opt-in. Enable it with `agx tailscale enable`.");
	} else if (!status.authReady) {
		info(
			status.authMode === "oauth"
				? "Set the OAuth client id and secret, then run `agx tailscale up`."
				: "Store an auth key with `agx tailscale enable --auth-key-stdin`.",
		);
	}
}

export async function tailscaleDisableCommand(
	options: TailscaleDisableOptions,
): Promise<void> {
	const profileName = resolveProfileName(options.profile);
	// The profile is switched off first. If it cannot be (config.json is not valid, or another command
	// keeps the config lock) this stops here, and the stored secret is still there.
	const next = updateProfile(profileName, (profile) => ({
		tailscale: { ...profile.tailscale, enabled: false },
	}));
	let forgot = false;
	if (options.forget) {
		forgot = forgetTailscaleSecret(profileName);
	}
	heading("agx tailscale disable");
	kv("profile", profileName);
	kv("opted in", "no");
	if (options.forget) {
		kv("secrets", forgot ? "removed" : "none stored");
	}
	info(
		"Commands no longer start a Tailscale proxy for this profile. The relays in the profile are unchanged.",
	);
	json({
		profile: profileName,
		enabled: next.tailscale.enabled,
		forgot,
	});
}
