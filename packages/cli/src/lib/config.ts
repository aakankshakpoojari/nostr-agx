import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import { decodeRoomKey } from "@nostr-agx/buzz";
import {
	type CredentialEntry,
	type CredentialSource,
	getCredential,
	isExpired,
	originOf,
	setCredential,
} from "./credentials.js";
import {
	AgxCliError,
	authError,
	configError,
	EXIT,
	type ExitCode,
	usageError,
} from "./errors.js";
import { assertConfigLockHeld, withConfigLock } from "./config-lock.js";
import { notice } from "./output.js";
import { configPath, writePrivateJson } from "./paths.js";
import { isPastedSecretKey } from "./peer.js";
import { runtime } from "./runtime.js";
import {
	isWellFormedApiKey,
	malformedApiKeyError,
	rememberSecret,
} from "./secrets.js";

/**
 * Profile store. A profile is one (identity, API credential, organization,
 * relay set, peer allowlist) tuple — so "the same agent seen by another org" and
 * "a second agent on the same relay" are both just a second profile, which is
 * what makes the cross-org discovery step of the walkthrough runnable at all.
 */

/** Where a new profile, and `agx login`, point by default. */
export const DEFAULT_API_BASE_URL = "https://app.ellaworks.ai";

/** The 0.3 default. A profile that still stores it is treated as "never set"
 * by `agx login` only; every other command keeps using what is stored. */
export const LEGACY_DEFAULT_API_BASE_URL = "http://localhost:3000";

/**
 * Opt-in Tailscale integration for this profile. Tailscale is transport-only:
 * `@nostr-agx/tailscale` starts a bundled tsnet node and its loopback SOCKS5
 * proxy, and `NostrTransport` routes relay WebSockets through that proxy. No
 * `tailscale` command is installed or required, and no tailnet relay URL is
 * derived or adopted.
 *
 * Nothing here is used unless `enabled` is true (or a command passes
 * `--tailscale`). Secrets are never stored in `config.json`; see
 * `loadTailscaleSecret` in lib/tailscale/credentials.ts.
 */
export const tailscaleOAuthSchema = z.object({
	/** The OAuth service to ask for a key. Tailscale's own client-credentials
	 * endpoint is the default; a custom authentication service may return an
	 * `authKey` directly instead. */
	tokenUrl: z.string().default("https://api.tailscale.com/api/v2/oauth/token"),
	/** How the client secret is presented to the token endpoint. Tailscale's
	 * documentation uses HTTP Basic; a custom service may want it in the form. */
	tokenAuth: z.enum(["basic", "post"]).default("basic"),
	clientId: z.string().nullable().default(null),
	scope: z.string().nullable().default(null),
	/** Tailscale tailnet, or `-` for the default tailnet. */
	tailnet: z.string().default("-"),
	/** Only used when the OAuth service returns an access token instead of an
	 * auth key: the Tailscale API that mints one. */
	apiBaseUrl: z.string().default("https://api.tailscale.com/api/v2"),
	/** Optional tags for a minted auth key. They must exist in the tailnet ACL. */
	tags: z.array(z.string()).default([]),
});

export const tailscaleProfileSchema = z.object({
	enabled: z.boolean().default(false),
	/** Hostname to request for the tsnet node. Defaults to `agx-<profile>`. */
	hostname: z.string().nullable().default(null),
	/** `key`: use a Tailscale auth key. `oauth`: ask the configured service. */
	authMode: z.enum(["key", "oauth"]).default("key"),
	oauth: tailscaleOAuthSchema.prefault({}),
	/**
	 * tsnet state directory. Left null by default so every run enrolls a fresh
	 * ephemeral node and a one-off key's tags are actually applied; tsnet ignores
	 * an auth key when it finds an already-enrolled node in its state.
	 */
	stateDir: z.string().nullable().default(null),
	/** Register ephemeral nodes. Defaults to true. */
	ephemeral: z.boolean().default(true),
	/** Control server URL, for a tailnet run by Headscale or another
	 * non-Tailscale control server. Null joins Tailscale's own control
	 * plane. Must be `https:`, or `http:` on a loopback host only. */
	controlUrl: z.string().nullable().default(null),
});

export const profileSchema = z.object({
	apiBaseUrl: z.string().default(DEFAULT_API_BASE_URL),
	/** 0.3 kept the API key here. 0.4 never writes one; a stored one is still
	 * read (lowest precedence) and is moved to `credentials.json` on the next
	 * config write. */
	apiKey: z.string().nullable().default(null),
	orgSlug: z.string().nullable().default(null),
	relays: z.array(z.string()).default(["ws://127.0.0.1:7447"]),
	/** Display label advertised on the Agent Card. */
	org: z.string().nullable().default(null),
	nip05: z.string().nullable().default(null),
	/** Hex pubkeys this agent will accept task requests from. Default-deny: an
	 * empty list means nobody, which is the SPEC's required posture. */
	allow: z.array(z.string()).default([]),
	/** The Buzz relay room coordination goes to (NIP-29). Distinct from `relays`,
	 * which carries the 1:1 payload transport: a task envelope never touches the
	 * room relay. See lib/room-relay.ts. */
	roomRelay: z.string().nullable().default(null),
	/** PEM file to trust for a `wss://` room relay behind a TLS terminator with
	 * a private CA. Empty for relays with publicly trusted certificates. */
	roomRelayCa: z.string().nullable().default(null),
	/** Emission filter for the room(s): `all` (the resolved default) posts
	 * everything — lifecycle, handler lines and `debug` (an LLM's thinking
	 * trace); `log` drops the debug trace; `status` is the lifecycle only.
	 * The `rooms` bindings can override this per room. */
	roomEvents: z.enum(["all", "log", "status"]).nullable().default(null),
	/** Client-side room encryption key (AES-256, hex or base64) shared by this
	 * profile's Buzz rooms. It seals kind:9 bodies before they reach the relay
	 * and is NEVER sent to it — the relay operator cannot read sealed bodies.
	 * Prefer the AGX_ROOM_KEY environment variable or a secret store: this
	 * on-disk copy sits beside the profile in plain text. Null = rooms run in
	 * plaintext. */
	roomKey: z.string().nullable().default(null),
	/** Per-room keyring: room id (`h`) → AES-256 key (hex/base64). A client in
	 * several sealed meetings holds one key per room; the room's `h` picks the
	 * key. Written by `agx room receive` (an imported share) and
	 * `agx room rotate` (a fresh key) — prefer a secret store / env for the
	 * single-room deployment key. This on-disk copy sits in plain text. */
	roomKeys: z.record(z.string().min(1), z.string()).default({}),
	/** Keys a rotation retired, still readable under: room id → old keys.
	 * Sealed history stays openable after a rotation without the old key ever
	 * sealing again. Cleared per room by `agx room forget`. */
	roomKeysRetired: z.record(z.string().min(1), z.array(z.string())).default({}),
	/** The peer that set each room's key, room id → hex pubkey: the room's key
	 * ADMIN as the first accepted share recorded it (or the local room
	 * record's requester). Written by key-share ingestion; never a settable.
	 * A share from anyone else must not replace an armed key — an ordinary
	 * allowed peer must never be able to re-key a room it does not administer. */
	roomKeyAdmin: z.record(z.string().min(1), z.string().length(64)).default({}),
	/** The mint time of the newest accepted share per room, room id → seconds.
	 * A share minted BEFORE it is stale — the two-day replay window re-covers
	 * old shares in no fixed order, and the wrap timestamps are backdated, so
	 * the RUMOR's mint time (inside the seal) is the only ordering signal.
	 * Written by key-share ingestion; never a settable. */
	roomKeysSharedAt: z.record(z.string().min(1), z.number().int()).default({}),
	/** NIP-OA owner attestation (NIP-OA.md in the Buzz checkout): the OWNER
	 * authorizes THIS profile's key to publish under its own authorship.
	 * Carried on the NIP-42 AUTH event, so the relay's membership gate admits
	 * the agent through its owner's membership — no per-agent admission at
	 * the relay; room staffing governs the rest. Minted by
	 * `agx room attest --owner <profile>`; the owner's SECRET never lands
	 * here (only its pubkey and the signature, which are public). */
	roomAttestation: z
		.object({
			owner: z.string().length(64),
			conditions: z.string(),
			sig: z.string().length(128),
		})
		.nullable()
		.default(null),
	/** Local room bindings: capability → Buzz room. Local-first policy — a
	 * binding never crosses the wire; serve consults it per task when `--room`
	 * is not given. All bindings use the profile's `roomRelay`. */
	rooms: z
		.array(
			z.object({
				capability: z.string().min(1),
				room: z.string().min(1),
				/** Emission filter for that room (default "log"). */
				events: z.enum(["all", "log", "status"]).optional(),
			}),
		)
		.default([]),
	/** Opt-in Tailscale reachability. See tailscaleProfileSchema. */
	tailscale: tailscaleProfileSchema.prefault({}),
});

export type Profile = z.infer<typeof profileSchema>;

export const configSchema = z.object({
	version: z.literal(1).default(1),
	currentProfile: z.string().default("default"),
	profiles: z.record(z.string(), profileSchema).default({}),
});

export type AgxConfig = z.infer<typeof configSchema>;

const EMPTY_PROFILE: Profile = profileSchema.parse({});

export function loadConfig(): AgxConfig {
	const path = configPath();
	if (!existsSync(path)) {
		return configSchema.parse({});
	}
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		throw configError(
			`${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
			`Fix or delete the file, then re-run: rm ${path}`,
		);
	}
	const parsed = configSchema.safeParse(raw);
	if (!parsed.success) {
		throw configError(
			`${path} does not match the expected shape.`,
			`Fix or delete the file, then re-run: rm ${path}`,
		);
	}
	return parsed.data;
}

/**
 * Write `config.json`. A key this version does not know (a newer version wrote
 * it, or someone added it by hand), at the top level or inside a profile,
 * including object-valued profile settings, is written back as it was read,
 * after the known keys. Known keys are always
 * written from `config`.
 */
export function saveConfig(config: AgxConfig): void {
	const next = withUnknownKeys(migrateLegacyKeys(config, storedConfig()));
	try {
		writePrivateJson(configPath(), next, { beforePublish: assertConfigLockHeld });
	} catch (error) {
		// JSON.stringify runs out of stack on a value nested thousands of levels
		// deep, before anything is written: the file is as it was.
		if (error instanceof RangeError) {
			throw configError(
				`${configPath()} holds a value that is nested too deeply, or is too large, to write back, so config was not saved.`,
				`Flatten or remove that value by hand in ${configPath()}, then re-run.`,
			);
		}
		throw error;
	}
}

const KNOWN_CONFIG_KEYS: ReadonlySet<string> = new Set(
	Object.keys(configSchema.shape),
);
/** `value` if it is a JSON object, else null (an array, a string, a number...). */
function asObject(value: unknown): Record<string, unknown> | null {
	return typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown> | null)
		: null;
}

/** `config.json` as plain JSON, or undefined if there is none or it is not JSON.
 * Only used to find keys to keep: {@link loadConfig} is what refuses a bad file. */
function storedJson(): unknown {
	try {
		return JSON.parse(readFileSync(configPath(), "utf8"));
	} catch {
		return undefined;
	}
}

/** The entries of `value` whose key is not in `known`, in file order. */
function unknownKeysOf(
	value: unknown,
	known: ReadonlySet<string>,
): Record<string, unknown> {
	return Object.fromEntries(
		Object.entries(asObject(value) ?? {}).filter(([key]) => !known.has(key)),
	);
}

function objectSchema(schema: z.core.$ZodType): z.ZodObject | null {
	if (schema instanceof z.ZodObject) {
		return schema;
	}
	if (schema instanceof z.ZodDefault || schema instanceof z.ZodPrefault) {
		return objectSchema(schema.unwrap());
	}
	return null;
}

function mergeUnknownKeys(
	value: Record<string, unknown>,
	stored: unknown,
	schema: z.ZodObject,
): Record<string, unknown> {
	const storedObject = asObject(stored);
	const merged = { ...value };
	for (const [key, fieldSchema] of Object.entries(schema.shape)) {
		const nestedSchema = objectSchema(fieldSchema);
		const nested = asObject(merged[key]);
		if (nestedSchema && nested) {
			merged[key] = mergeUnknownKeys(nested, storedObject?.[key], nestedSchema);
		}
	}
	return {
		...merged,
		...unknownKeysOf(storedObject, new Set(Object.keys(schema.shape))),
	};
}

/** `config` plus the unknown keys now on disk, each on the profile (or the top
 * level) it was read from. A profile that is not in `config` is not written. */
function withUnknownKeys(config: AgxConfig): Record<string, unknown> {
	const stored = asObject(storedJson());
	const storedProfiles = asObject(stored?.profiles);
	return {
		...config,
		profiles: Object.fromEntries(
			Object.entries(config.profiles).map(([name, profile]) => [
				name,
				mergeUnknownKeys(profile, storedProfiles?.[name], profileSchema),
			]),
		),
		...unknownKeysOf(stored, KNOWN_CONFIG_KEYS),
	};
}

/** `config.json` as it is on disk right now, or null if there is none (or it
 * cannot be read, in which case there is nothing on disk to migrate from). */
function storedConfig(): AgxConfig | null {
	try {
		return existsSync(configPath()) ? loadConfig() : null;
	} catch {
		return null;
	}
}

/**
 * Move every 0.3 `config.json` key into `credentials.json` now, before
 * anything else changes the profile. A caller about to change `apiBaseUrl`
 * runs this first, so the key is bound (and any mismatch reported) against
 * the server it was used with.
 */
export function migrateLegacyKeysNow(): void {
	withConfigLock(() => {
		const config = storedConfig();
		if (config && Object.values(config.profiles).some((p) => p.apiKey)) {
			saveConfig(config);
		}
	});
}

/**
 * Move every 0.3 `config.json` key into `credentials.json` (as
 * `source: "migrated"`) before `config.json` is written again. The credential
 * is written first, so a crash between the two writes leaves the key in both
 * files, never in neither.
 *
 * The key is bound to the `apiBaseUrl` stored NEXT TO IT on disk — the server
 * it was used with — never to one this very write is about to set: otherwise
 * `agx config set apiBaseUrl <other>` would hand an old key to the new server.
 */
function migrateLegacyKeys(
	config: AgxConfig,
	stored: AgxConfig | null,
): AgxConfig {
	for (const [name, profile] of Object.entries(config.profiles)) {
		if (!profile.apiKey) {
			continue;
		}
		if (getCredential(name)) {
			notice(
				`Removed the API key of profile "${name}" from config.json: credentials.json already holds this profile's credential, which takes precedence.`,
			);
		} else {
			const before = stored?.profiles[name];
			const usedWith =
				before?.apiKey === profile.apiKey
					? before.apiBaseUrl
					: profile.apiBaseUrl;
			const origin = originOf(usedWith);
			if (!origin) {
				// Cannot bind it to an origin; leave it where it is rather than
				// lose it. `agx doctor` reports the bad apiBaseUrl.
				continue;
			}
			setCredential(name, {
				apiBaseUrl: origin,
				apiKey: profile.apiKey,
				apiKeyId: null,
				source: "migrated",
				clientId: null,
				organization: null,
				user: null,
				scopes: null,
				expiresAt: null,
				createdAt: new Date(runtime().now()).toISOString(),
			});
			notice(
				`Moved the API key of profile "${name}" from config.json to credentials.json; it is now only ever sent to ${origin}.`,
			);
		}
		profile.apiKey = null;
	}
	return config;
}

/** Where a typed profile name came from. It decides the wording of a refusal. */
export type ProfileNameSource = "flag" | "env" | "argument";

const PROFILE_NAME_REFUSAL: Record<ProfileNameSource, { given: string; fix: string }> = {
	flag: {
		given: "with -p/--profile",
		fix: "Use a short name, for example:  agx -p work identity new",
	},
	env: {
		given: "in the AGX_PROFILE environment variable",
		fix: "Unset it, or set a short name:  unset AGX_PROFILE  (or  export AGX_PROFILE=work)",
	},
	argument: {
		given: "to `agx config use`",
		fix: "Use a short name, for example:  agx config use work",
	},
};

/**
 * A profile name is printed back by almost every command and becomes a folder
 * name under AGX_HOME, so a secret key pasted there by mistake must be refused
 * before it is printed or written. The message never contains the value.
 */
export function refuseSecretKeyAsProfileName(name: string, source: ProfileNameSource): void {
	if (isPastedSecretKey(name)) {
		const { given, fix } = PROFILE_NAME_REFUSAL[source];
		throw usageError(
			`The profile name given ${given} is a secret key (nsec1…), so it is not used and not shown here.`,
			fix,
		);
	}
}

/** Resolve the active profile name: flag, then env, then the stored default. */
export function resolveProfileName(flag?: string): string {
	const typed = flag ?? process.env.AGX_PROFILE;
	if (typed !== undefined) {
		refuseSecretKeyAsProfileName(typed, flag !== undefined ? "flag" : "env");
		return typed;
	}
	return loadConfig().currentProfile;
}

export function getProfile(name: string): Profile {
	const config = loadConfig();
	return config.profiles[name] ?? { ...EMPTY_PROFILE };
}

/** Saving a profile never changes which profile is active: only `agx config use`
 * does. A home nobody has chosen on stays on `default`. */
export function saveProfile(name: string, profile: Profile): void {
	const config = loadConfig();
	config.profiles[name] = profile;
	saveConfig(config);
}

/**
 * Change a profile and save it, holding the config lock for the whole read-modify-write
 * so two overlapping `agx` commands cannot drop each other's change.
 *
 * Pass a function when the new value depends on the old one (adding to or removing
 * from the allowlist): it receives the profile as it is on disk once the lock is held,
 * not a copy read earlier. A plain patch is applied over the same fresh read.
 */
export function updateProfile(
	name: string,
	change: Partial<Profile> | ((current: Profile) => Partial<Profile>),
): Profile {
	return withConfigLock(() => {
		const current = getProfile(name);
		const next = { ...current, ...(typeof change === "function" ? change(current) : change) };
		saveProfile(name, next);
		return next;
	});
}

/** Environment overrides are applied per-read rather than persisted, so a
 * one-off `AGX_API_KEY=… agx search` never mutates the stored profile. */
export function effectiveProfile(name: string): Profile {
	const stored = getProfile(name);
	return {
		...stored,
		apiBaseUrl: process.env.AGX_API_URL ?? stored.apiBaseUrl,
		apiKey: process.env.AGX_API_KEY ?? stored.apiKey,
		orgSlug: process.env.AGX_ORG ?? stored.orgSlug,
		relays: process.env.AGX_RELAY
			? process.env.AGX_RELAY.split(",").map((r) => r.trim())
			: stored.relays,
		// Client-side room encryption (BYO key): env first, then the stored
		// key. An EMPTY env value never shadows the stored one (an exported-
		// but-unset AGX_ROOM_KEY= must not silently turn sealing off) — the
		// same fall-through the key resolver applies at use time.
		roomKey: process.env.AGX_ROOM_KEY?.trim() ? process.env.AGX_ROOM_KEY!.trim() : stored.roomKey,
		tailscale: {
			...stored.tailscale,
			// Per-run opt-in/out, without rewriting the profile.
			enabled:
				process.env.AGX_TAILSCALE === "1" || process.env.AGX_TAILSCALE === "true"
					? true
					: process.env.AGX_TAILSCALE === "0" ||
							process.env.AGX_TAILSCALE === "false"
						? false
						: stored.tailscale.enabled,
			hostname: process.env.AGX_TAILSCALE_HOSTNAME ?? stored.tailscale.hostname,
			stateDir: process.env.AGX_TAILSCALE_STATE_DIR ?? stored.tailscale.stateDir,
		},
	};
}

export interface ApiCredentials {
	baseUrl: string;
	apiKey: string;
	orgSlug: string;
}

/** Where a key came from, in precedence order. */
export type ApiKeySource = "env" | CredentialSource | "legacy-config";

export interface ResolvedApiKey {
	profileName: string;
	/** The effective API base, already checked by {@link assertApiBaseUrl}. */
	baseUrl: string;
	apiKey: string;
	source: ApiKeySource;
	/** The `credentials.json` entry the key came from, if it came from one. */
	entry: CredentialEntry | null;
}

export interface ResolvedApiCredentials extends ApiCredentials, ResolvedApiKey {}

function isLoopbackHost(hostname: string): boolean {
	return (
		hostname === "localhost" ||
		hostname === "127.0.0.1" ||
		hostname === "[::1]" ||
		hostname === "::1"
	);
}

/**
 * Check a base URL before any credential is sent to it, and normalise it (no
 * trailing slash).
 *
 * - `https:`, or `http:` only for localhost / 127.0.0.1 / ::1: a key sent over
 *   plain http to anything else is readable by every hop in between;
 * - no user name or password, query or fragment: none of them belong in a base
 *   URL, and each is a way to smuggle a lookalike past a reader.
 */
export function assertApiBaseUrl(
	raw: string,
	options?: { exitCode?: ExitCode; label?: string },
): string {
	const exitCode = options?.exitCode ?? EXIT.config;
	const label = options?.label ?? "apiBaseUrl";
	const fail = (problem: string, shown: string) =>
		new AgxCliError(`${label} ${shown} ${problem}`, {
			exitCode,
			remediation: `Use the server's origin, for example ${DEFAULT_API_BASE_URL}, or http://localhost:3000 for a local stack.`,
		});
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw fail("is not a URL.", JSON.stringify(raw));
	}
	if (url.username || url.password) {
		// Never echo it: the password is the part that would be printed.
		throw fail("must not contain a user name or password.", "(redacted)");
	}
	const shown = JSON.stringify(raw);
	if (url.protocol !== "https:" && url.protocol !== "http:") {
		throw fail("must be an https:// URL.", shown);
	}
	if (url.search || url.hash || raw.includes("?") || raw.includes("#")) {
		throw fail("must not contain a query or fragment.", shown);
	}
	if (url.protocol === "http:" && !isLoopbackHost(url.hostname)) {
		throw fail(
			"uses plain http, which is only allowed for localhost, 127.0.0.1 and ::1.",
			shown,
		);
	}
	return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

/** The API base every API command talks to: `AGX_API_URL`, else the profile's. */
export function effectiveApiBaseUrl(profileName: string): {
	raw: string;
	label: string;
} {
	const env = process.env.AGX_API_URL;
	return env
		? { raw: env, label: "AGX_API_URL" }
		: {
				raw: getProfile(profileName).apiBaseUrl,
				label: `apiBaseUrl of profile "${profileName}"`,
			};
}

/**
 * Whether someone chose the server {@link effectiveApiBaseUrl} names:
 * `AGX_API_URL` is set, or the profile stores an `apiBaseUrl` on another
 * origin than a built-in default. A stored default says nothing either way:
 * config.json records {@link DEFAULT_API_BASE_URL} the first time anything
 * writes the profile, and every 0.3 profile stored
 * {@link LEGACY_DEFAULT_API_BASE_URL} without anyone choosing it.
 */
export function apiBaseUrlWasChosen(profileName: string): boolean {
	if (process.env.AGX_API_URL) {
		return true;
	}
	const origin = originOf(getProfile(profileName).apiBaseUrl);
	return (
		origin !== null &&
		origin !== originOf(DEFAULT_API_BASE_URL) &&
		origin !== originOf(LEGACY_DEFAULT_API_BASE_URL)
	);
}

/**
 * The extra way out for a key that was stored by hand (`manual`) or moved out
 * of a 0.3 `config.json` (`migrated`): such a key is bound to whatever server
 * the profile named when it was stored, so a Settings key stored BEFORE
 * `apiBaseUrl` was set is bound to the default server. If it really belongs to
 * `targetOrigin`, storing it again binds it there. agx never rebinds a key on
 * its own: that would undo the binding.
 */
export function rebindHint(
	source: CredentialSource,
	targetOrigin: string,
): string {
	if (source === "login") {
		return "";
	}
	return `\n  or, if this is a Settings key minted on ${targetOrigin}, store it again now that the profile points there:\n    printf %s "$KEY" | agx config set apiKey --stdin`;
}

/**
 * Find the API key for a profile, in precedence order:
 *
 *   1. `AGX_API_KEY` (the caller supplied both key and target; no binding);
 *   2. the profile's `credentials.json` entry, which is refused outright when
 *      its origin is not the effective base's origin (exit 3, nothing sent) and
 *      when it has expired (exit 4);
 *   3. a 0.3 key still in `config.json`.
 *
 * None of them: exit 3 with `agx login`.
 */
export function resolveApiKey(profileName: string): ResolvedApiKey {
	const base = effectiveApiBaseUrl(profileName);
	const baseUrl = assertApiBaseUrl(base.raw, { label: base.label });

	const envKey = process.env.AGX_API_KEY;
	if (envKey) {
		if (!isWellFormedApiKey(envKey)) {
			throw malformedApiKeyError("AGX_API_KEY", {
				remediation:
					"Set AGX_API_KEY to the key alone (no spaces or line breaks), or unset it to use this profile's own credential:\n    unset AGX_API_KEY",
			});
		}
		rememberSecret(envKey);
		return {
			profileName,
			baseUrl,
			apiKey: envKey,
			source: "env",
			entry: null,
		};
	}

	const entry = getCredential(profileName);
	if (entry) {
		const keyOrigin = originOf(entry.apiBaseUrl);
		const targetOrigin = originOf(baseUrl);
		if (!keyOrigin || keyOrigin !== targetOrigin) {
			throw configError(
				`The credential of profile "${profileName}" was issued for ${keyOrigin ?? entry.apiBaseUrl}, but this command would send it to ${targetOrigin}. Nothing was sent.`,
				`A key is only ever sent to the server that issued it. Either go back to that server:\n    agx config set apiBaseUrl ${keyOrigin ?? entry.apiBaseUrl}${process.env.AGX_API_URL ? "\n  (and unset AGX_API_URL)" : ""}\n  or log in to this one:\n    agx login --api-base-url ${targetOrigin}${rebindHint(entry.source, targetOrigin ?? baseUrl)}`,
			);
		}
		if (isExpired(entry, runtime().now())) {
			throw authError(
				`The login of profile "${profileName}" expired on ${entry.expiresAt}.`,
				"Log in again:\n    agx login",
			);
		}
		if (!isWellFormedApiKey(entry.apiKey)) {
			throw malformedApiKeyError(
				`The API key stored for profile "${profileName}" in credentials.json`,
			);
		}
		rememberSecret(entry.apiKey);
		return {
			profileName,
			baseUrl,
			apiKey: entry.apiKey,
			source: entry.source,
			entry,
		};
	}

	const stored = getProfile(profileName);
	if (stored.apiKey) {
		if (!isWellFormedApiKey(stored.apiKey)) {
			throw malformedApiKeyError(
				`The 0.3 API key of profile "${profileName}" in config.json`,
			);
		}
		rememberSecret(stored.apiKey);
		return {
			profileName,
			baseUrl,
			apiKey: stored.apiKey,
			source: "legacy-config",
			entry: null,
		};
	}

	throw configError(
		`Profile "${profileName}" is not logged in.`,
		"agx login\n  (CI: printf %s \"$KEY\" | agx config set apiKey --stdin)",
	);
}

/**
 * Everything an Agent Index call needs: {@link resolveApiKey} plus the
 * organization, from `--org` > `AGX_ORG` > the profile's `orgSlug` > the
 * login's own organization.
 *
 * A login key is bound to one organization, so asking it to act on another is
 * refused here (exit 4) rather than by a 403 from the server.
 */
export function resolveApiCredentials(
	profileName: string,
	options?: { org?: string },
): ResolvedApiCredentials {
	const key = resolveApiKey(profileName);
	const loginOrg = key.entry?.organization?.slug ?? null;
	const orgSlug =
		options?.org ??
		process.env.AGX_ORG ??
		getProfile(profileName).orgSlug ??
		loginOrg;
	if (!orgSlug) {
		throw configError(
			`Profile "${profileName}" has no organization slug.`,
			"agx login   (or: agx config set orgSlug <slug>)",
		);
	}
	if (loginOrg && orgSlug !== loginOrg) {
		throw authError(
			`This login is for organization "${loginOrg}", not "${orgSlug}".`,
			`A login key acts on one organization. Log in to the other one in its own profile:\n    agx --profile ${orgSlug} login --org ${orgSlug}`,
		);
	}
	return { ...key, orgSlug };
}

const SETTABLE = [
	"apiBaseUrl",
	"apiKey",
	"orgSlug",
	"relays",
	"roomRelay",
	"roomRelayCa",
	"roomEvents",
	"roomKey",
	"roomKeys",
	"roomKeysRetired",
	"roomAttestation",
	"rooms",
	"org",
	"nip05",
] as const;

export type SettableKey = (typeof SETTABLE)[number];

export function assertSettableKey(key: string): SettableKey {
	if (!(SETTABLE as readonly string[]).includes(key)) {
		throw usageError(
			`Unknown config key "${key}".`,
			`Settable keys: ${SETTABLE.join(", ")}`,
		);
	}
	return key as SettableKey;
}

export function coerceSettableValue(
	key: SettableKey,
	value: string,
): Partial<Profile> {
	if (key === "relays") {
		return {
			relays: value
				.split(",")
				.map((r) => r.trim())
				.filter(Boolean),
		};
	}
	if (key === "rooms") {
		// A structured key: the value is JSON (or `null` to clear).
		let raw: unknown;
		try {
			raw = JSON.parse(value);
		} catch (error) {
			throw usageError(
				`--value is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
				'Expected e.g. [{"capability":"invoice.review","room":"<channelId>"}] — or null to clear',
			);
		}
		if (raw === null) {
			return { rooms: [] };
		}
		const parsed = profileSchema.shape.rooms.safeParse(raw);
		if (!parsed.success) {
			throw usageError(
				`--value is not valid room bindings: ${parsed.error.issues[0]?.message ?? "schema mismatch"}`,
				'Expected e.g. [{"capability":"invoice.review","room":"<channelId>"}] — or null to clear',
			);
		}
		return { rooms: parsed.data };
	}
	if (key === "roomEvents") {
		const parsed = profileSchema.shape.roomEvents.safeParse(value === "null" ? null : value);
		if (!parsed.success) {
			throw usageError(`"${value}" is not a room events filter.`, "Use all, log or status (null clears)");
		}
		return { roomEvents: parsed.data };
	}
	if (key === "roomKey") {
		if (value === "null" || value === "") {
			return { roomKey: null };
		}
		// A bad key must fail at set time, not at the first room post.
		try {
			decodeRoomKey(value);
		} catch (error) {
			// A near-miss (a truncated paste, an nsec1… pasted into the wrong
			// command) must never be echoed back — into the terminal or the
			// logs. Remember it for redaction, name the problem, quote nothing.
			rememberSecret(value);
			throw usageError(
				"The value given for roomKey is not a room encryption key.",
				`(${error instanceof Error ? error.message : String(error)})\nGenerate one with: agx room keygen\n  (null clears the key — rooms then run in plaintext)`,
			);
		}
		return { roomKey: value.trim() };
	}
	if (key === "roomKeys" || key === "roomKeysRetired") {
		// A structured key: the value is JSON (or `null` to clear). Per-room
		// keyring entries — room id → key (`roomKeys`, what `room receive` and
		// `room rotate` write) and room id → retired keys (`roomKeysRetired`).
		let raw: unknown;
		try {
			raw = JSON.parse(value);
		} catch (error) {
			throw usageError(
				`--value is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
				key === "roomKeys"
					? 'Expected {"<channelId>":"<64-hex room key>"} — or null to clear. Prefer agx room receive / agx room rotate.'
					: 'Expected {"<channelId>":["<64-hex room key>", …]} — or null to clear.',
			);
		}
		if (raw === null) {
			return key === "roomKeys" ? { roomKeys: {} } : { roomKeysRetired: {} };
		}
		if (key === "roomKeys") {
			const record = raw as Record<string, unknown>;
			for (const [roomId, text] of Object.entries(record ?? {})) {
				if (typeof text !== "string") {
					throw usageError(`The roomKeys entry for "${roomId}" is not a key string.`);
				}
				try {
					decodeRoomKey(text);
				} catch (error) {
					rememberSecret(text);
					throw usageError(
						`The roomKeys entry for "${roomId}" is not a room encryption key.`,
						`(${error instanceof Error ? error.message : String(error)})`,
					);
				}
			}
			return { roomKeys: record as Record<string, string> };
		}
		const parsed = profileSchema.shape.roomKeysRetired.safeParse(raw);
		if (!parsed.success) {
			throw usageError(
				"--value is not a valid roomKeysRetired record.",
				'Expected {"<channelId>":["<64-hex room key>", …]} — or null to clear.',
			);
		}
		return { roomKeysRetired: parsed.data };
	}
	if (key === "roomAttestation") {
		// A structured key: the value is JSON (or `null` to clear). Prefer
		// minting with `agx room attest --owner <profile>`, which validates the
		// signature at mint time.
		let raw: unknown;
		try {
			raw = JSON.parse(value);
		} catch (error) {
			throw usageError(
				`--value is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
				'Expected {"owner":"<64 hex>","conditions":"kind=9","sig":"<128 hex>"} — or null to clear',
			);
		}
		if (raw === null) {
			return { roomAttestation: null };
		}
		const parsed = profileSchema.shape.roomAttestation.safeParse(raw);
		if (!parsed.success) {
			throw usageError(
				`--value is not a valid owner attestation: ${parsed.error.issues[0]?.message ?? "schema mismatch"}`,
				'Expected {"owner":"<64 hex>","conditions":"kind=9","sig":"<128 hex>"} — or null to clear',
			);
		}
		return { roomAttestation: parsed.data };
	}
	return { [key]: value } as Partial<Profile>;
}
