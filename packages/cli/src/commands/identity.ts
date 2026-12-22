import { dirname } from "node:path";
import { normalizePubkey, toNpub } from "@nostr-agx/nostr";
import kleur from "kleur";
import {
	effectiveProfile,
	resolveProfileName,
	updateProfile,
} from "../lib/config.js";
import { AgxCliError, EXIT, usageError } from "../lib/errors.js";
import {
	createIdentity,
	identityExists,
	type IdentityFile,
	identityFromSecret,
	loadIdentity,
	loadIdentityFile,
	parseSecretInput,
	saveIdentity,
	toNsec,
} from "../lib/identity.js";
import { heading, info, json, kv, ok, say, warn } from "../lib/output.js";
import { HardLinksUnavailableError, identityPath, PrivateFileExistsError } from "../lib/paths.js";
import { toDisplayNpub, toHexPubkey } from "../lib/peer.js";
import { signNonceEvent } from "../lib/proof.js";
import { readStdin } from "../lib/stdin.js";

export interface IdentityOptions {
	profile?: string;
	force?: boolean;
	yes?: boolean;
	hex?: boolean;
	nsec?: boolean;
	stdin?: boolean;
}

const NEW_REMEDIATION =
	"A listing's address is immutable, so replacing a key orphans any listing bound to it. To make a second agent, use another profile:\n    agx identity new --profile second\n  To replace this one anyway:\n    agx identity new --force";

const IMPORT_REMEDIATION =
	"Import into a fresh profile:\n    agx identity import <nsec> --profile imported\n  Or overwrite:  agx identity import <nsec> --force";

function alreadyHasIdentity(profileName: string, remediation: string): AgxCliError {
	return new AgxCliError(`Profile "${profileName}" already has an identity.`, {
		exitCode: EXIT.config,
		remediation,
	});
}

/** The two commands that save an identity, for the advice each one gives when it cannot. */
type SaveKind = "new" | "import";

const EXISTS_REMEDIATION: Record<SaveKind, string> = {
	new: NEW_REMEDIATION,
	import: IMPORT_REMEDIATION,
};

const COMMAND: Record<SaveKind, string> = {
	new: "agx identity new",
	import: "agx identity import <nsec>",
};

function noHardLinks(profileName: string, kind: SaveKind): AgxCliError {
	return new AgxCliError(
		`Cannot create the identity of profile "${profileName}" in ${dirname(identityPath(profileName))}: that file system cannot make hard links, which agx needs to create an identity without any chance of replacing one.`,
		{
			exitCode: EXIT.config,
			remediation: `Keep the agx folder on a disk that can:\n    AGX_HOME=/path/on/another/disk ${COMMAND[kind]}\n  Or, if you know this profile has no identity yet, skip the check:\n    ${COMMAND[kind]} --force`,
		},
	);
}

/**
 * Save a new identity. Without --force the file is created only if nothing is
 * there when it is written, so a second run for the same profile that got past
 * the early check is refused the same way and the key that is there stays.
 */
function saveNewIdentity(
	profileName: string,
	identity: IdentityFile,
	options: IdentityOptions,
	kind: SaveKind,
): void {
	try {
		saveIdentity(profileName, identity, { replace: options.force });
	} catch (error) {
		if (error instanceof PrivateFileExistsError) {
			throw alreadyHasIdentity(profileName, EXISTS_REMEDIATION[kind]);
		}
		if (error instanceof HardLinksUnavailableError) {
			throw noHardLinks(profileName, kind);
		}
		throw error;
	}
}

export function identityNewCommand(options: IdentityOptions): void {
	const profileName = resolveProfileName(options.profile);
	if (identityExists(profileName) && !options.force) {
		throw alreadyHasIdentity(profileName, NEW_REMEDIATION);
	}
	const identity = createIdentity("generated");
	saveNewIdentity(profileName, identity, options, "new");

	heading("identity created");
	kv("profile", profileName);
	kv("npub", identity.npub);
	kv("pubkey", identity.publicKey);
	kv("file", identityPath(profileName));
	say("");
	info(
		"Register it in an agent index with:  agx register --slug <slug> --display-name <name> --capability <key>",
	);
	json({ npub: identity.npub, pubkey: identity.publicKey });
}

export function identityShowCommand(options: IdentityOptions): void {
	const profileName = resolveProfileName(options.profile);
	const identity = loadIdentityFile(profileName);
	heading("identity");
	kv("profile", profileName);
	kv("npub", identity.npub);
	kv("pubkey", identity.publicKey);
	kv("created", identity.createdAt);
	kv("source", identity.source);
	kv("file", identityPath(profileName));
	json({
		npub: identity.npub,
		pubkey: identity.publicKey,
		createdAt: identity.createdAt,
	});
}

export async function identityImportCommand(
	secret: string | undefined,
	options: IdentityOptions,
): Promise<void> {
	const profileName = resolveProfileName(options.profile);
	if (identityExists(profileName) && !options.force) {
		throw alreadyHasIdentity(profileName, IMPORT_REMEDIATION);
	}
	let raw = secret;
	if (options.stdin || !raw) {
		raw = await readStdin();
	}
	if (!raw?.trim()) {
		throw usageError(
			"No secret key provided.",
			"agx identity import nsec1…    (or pipe it: echo nsec1… | agx identity import --stdin)",
		);
	}
	const identity = identityFromSecret(parseSecretInput(raw), "imported");
	saveNewIdentity(profileName, identity, options, "import");
	ok(`Imported identity ${identity.npub} into profile "${profileName}".`);
	json({ npub: identity.npub, pubkey: identity.publicKey });
}

export function identityExportCommand(options: IdentityOptions): void {
	const profileName = resolveProfileName(options.profile);
	const identity = loadIdentityFile(profileName);
	if (process.stdout.isTTY && !options.yes) {
		throw new AgxCliError(
			"Refusing to print a secret key to a terminal without confirmation.",
			{
				exitCode: EXIT.usage,
				remediation:
					"Pipe it somewhere, or confirm explicitly:\n    agx identity export --yes\n    agx identity export > key.txt",
			},
		);
	}
	// Deliberately bypasses the output helpers: this is data, not a report, and
	// must survive `--json` and a non-TTY pipe unchanged.
	console.log(
		options.hex
			? identity.secretKeyHex
			: toNsec(Buffer.from(identity.secretKeyHex, "hex")),
	);
}

/**
 * Sign an index key-possession challenge and print the signed event.
 *
 * This is the manual half of what `agx register` does end to end. `register`
 * fetches a nonce, signs it and submits the proof over HTTP with an API key;
 * this prints the signed event so it can be pasted into the index's submit
 * wizard, where the browser holds no private key and never should.
 *
 * The verifier checks exactly three things — the event's pubkey matches the key
 * being claimed, the content carries the nonce, and the signature validates —
 * so any signed event carrying the nonce works. This produces the most legible
 * one.
 *
 * NOTE: the index consumes the challenge atomically BEFORE verifying, so a
 * rejected proof burns the nonce. Every retry needs a fresh challenge.
 */
export async function identitySignCommand(
	nonce: string | undefined,
	options: IdentityOptions,
): Promise<void> {
	if (!nonce?.trim()) {
		throw usageError(
			"A challenge nonce is required.",
			"Request one from the index first — on its submit page in the browser, or with `agx register`.\n    agx identity sign <nonce>",
		);
	}

	const profileName = resolveProfileName(options.profile);
	const identity = loadIdentity(profileName);
	const event = await signNonceEvent(identity.signer, nonce.trim());

	// Deliberately bypasses the output helpers, for the same reason
	// `identityExportCommand` does: this is data to be pasted or piped, and it
	// must survive `--json` and a non-TTY pipe byte for byte.
	console.log(JSON.stringify(event));
}

export function identityAllowCommand(
	peers: string[],
	options: IdentityOptions,
): void {
	const profileName = resolveProfileName(options.profile);
	// Checked before anything is written, so a bad peer changes nothing.
	const added = peers.map((peer) => toHexPubkey(peer, "peer"));
	// The list is extended as it is on disk when the config lock is held, not as it was read earlier.
	updateProfile(profileName, (profile) => ({ allow: [...new Set([...profile.allow, ...added])] }));
	for (const peer of peers) {
		ok(`Allowed ${toDisplayNpub(peer)}`);
	}
	info(
		"A running `agx serve` picks this up on its next restart. Task requests from anyone else stay denied.",
	);
}

export function identityDenyCommand(
	peers: string[],
	options: IdentityOptions,
): void {
	const profileName = resolveProfileName(options.profile);
	const remove = new Set(peers.map((p) => toHexPubkey(p, "peer")));
	updateProfile(profileName, (profile) => ({
		allow: profile.allow.filter((hex) => !remove.has(hex)),
	}));
	for (const peer of peers) {
		ok(`Removed ${toDisplayNpub(peer)} from the allowlist.`);
	}
}

export function identityAllowListCommand(options: IdentityOptions): void {
	const profileName = resolveProfileName(options.profile);
	const profile = effectiveProfile(profileName);
	heading(`allowlist (profile "${profileName}")`);
	if (profile.allow.length === 0) {
		warn(
			"Empty — authorization is default-deny, so every task request will be refused.",
		);
		say(kleur.dim("  agx identity allow <npub>"));
	}
	// An entry that is not a valid peer key may be a secret key pasted in by
	// mistake, so it is named by its place in the list (counted from 1, as
	// `agx doctor` counts) and its text is never printed. A peer key is 32 bytes
	// (64 hex characters); `normalizePubkey` also accepts an npub that carries
	// another number of bytes, so the length is checked here.
	const allow: string[] = [];
	const invalidPositions: number[] = [];
	for (const [index, entry] of profile.allow.entries()) {
		const hex = normalizePubkey(entry);
		if (hex === null || hex.length !== 64) {
			invalidPositions.push(index + 1);
			say(
				`  ${kleur.yellow("!")} entry #${index + 1} is not a valid peer key and is not shown`,
			);
			continue;
		}
		const npub = toNpub(hex);
		allow.push(npub);
		say(`  ${npub}`);
	}
	if (invalidPositions.length > 0) {
		say(
			kleur.dim(
				'  To fix this, edit "allow" in config.json (agx config path shows where it is).',
			),
		);
	}
	json(invalidPositions.length === 0 ? { allow } : { allow, invalidPositions });
}
