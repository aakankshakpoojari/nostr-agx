import { BuzzClient, aesRoomCipher, decodeRoomKey, roomKeyringFromEntries, verifyOwnerAttestation, type BuzzClientOptions, type GiftWrapSource, type OwnerAttestation, type RoomCipher, type TlsCa } from "@nostr-agx/buzz";
import { createProxyWebSocket, resolveRelayProxy } from "@nostr-agx/nostr";
import type { AgxSigner } from "@nostr-agx/nostr";
import { existsSync, readFileSync } from "node:fs";
import { type Profile, effectiveProfile } from "./config.js";
import { configError } from "./errors.js";
import type { RoomEvents } from "./room-reporter.js";
import { rememberSecret } from "./secrets.js";
import { toHexPubkey } from "./peer.js";
import { warn } from "./output.js";
import { HANDSHAKE_TIMEOUT_MS, withHandshakeTimeout } from "./transport.js";
import { tailscaleRelayProxyForProfile } from "./tailscale/index.js";

/** Set once the "this room runs UNSEALED" warning has been printed — the
 * warning is for operators, not for every client this process builds. */
let unsealedWarned = false;

/** Sources whose "empty value ignored" warning has been printed — the same
 * source is re-resolved several times per process (serve's startup check and
 * resolveRoomKey), and the warning must not repeat. */
const emptySourceWarned = new Set<string>();

/**
 * Where the room commands find their Buzz relay. Precedence: an explicit
 * `--relay <url>`, the `AGX_ROOM_RELAY` environment variable, then the profile's
 * `roomRelay` config key:
 *
 *   agx config set roomRelay wss://localhost:3443
 *
 * This is deliberately separate from the profile's `relays`: room traffic goes
 * to the Buzz relay, while the 1:1 payload transport keeps using the profile's
 * AGX relay set. A task envelope never touches the room relay.
 */
export function resolveRoomRelayUrl(flag: string | undefined, profile: Profile): string {
	const url = flag ?? process.env.AGX_ROOM_RELAY ?? profile.roomRelay;
	if (!url) {
		throw configError(
			"This profile has no room relay configured.",
			"Point the room commands at your Buzz relay:\n    agx config set roomRelay wss://localhost:3443\n  (or pass --relay <url> / set AGX_ROOM_RELAY)",
		);
	}
	return url;
}

/**
 * TLS trust material for a `wss://` room relay whose terminator has a private
 * CA (a self-hosted relay behind a dev TLS proxy). Precedence: `--room-ca
 * <path>`, then the profile's `roomRelayCa` config key. The path must name a
 * PEM file; its contents are trusted IN ADDITION to the system roots.
 */
export function loadRoomCa(flag: string | undefined, profile: Profile): TlsCa | undefined {
	const path = flag ?? process.env.AGX_ROOM_RELAY_CA ?? profile.roomRelayCa ?? undefined;
	if (path === undefined || path === "") {
		return undefined;
	}
	if (!existsSync(path)) {
		throw configError(
			`The room relay CA file does not exist: ${path}`,
			"Point roomRelayCa at the PEM file the relay's TLS terminator serves, or clear it:\n    agx config set roomRelayCa <path-to-cert.pem>",
		);
	}
	return readFileSync(path);
}

/**
 * Which emissions the room(s) see. The default is `"all"` — the room is the
 * agent's full log, thinking trace included. `"log"` keeps the lifecycle plus
 * info/progress; `"status"` is the lifecycle only. Precedence: `--room-events`,
 * the `AGX_ROOM_EVENTS` environment variable, then the profile's `roomEvents`
 * config key:
 *
 *   agx config set roomEvents log     # quiet the room back down
 *
 * The `rooms` bindings can still override per room (`events` in the binding).
 */
export function resolveRoomEvents(flag: string | undefined, profile: Profile): RoomEvents {
	const value = flag ?? process.env.AGX_ROOM_EVENTS ?? profile.roomEvents ?? "all";
	if (value !== "all" && value !== "log" && value !== "status") {
		throw configError(`"${value}" is not a room events filter.`, "Use all, log or status.");
	}
	return value;
}

/**
 * The room key TEXT itself (hex/base64), by the same precedence
 * {@link resolveRoomKey} uses. The spawn provider needs the raw value: it
 * carries it to the spawned serve as `AGX_ROOM_KEY` in the child's
 * environment, so a sub-agent sealed into a room can READ (and seal) under
 * the same key even when the parent's key came from `--room-key` or the
 * profile — not only when it happened to ride `AGX_ROOM_KEY` in the
 * environment.
 *
 * An EMPTY value (an exported-but-unset `AGX_ROOM_KEY=`, a quoted-`""`
 * `--room-key`) never turns sealing off silently: it is ignored with a
 * warning and resolution falls through to the next source.
 */
export function resolveRoomKeyText(flag: string | undefined, profile: Profile): string | undefined {
	const sources: [string, string | null | undefined][] = [
		["--room-key", flag],
		["AGX_ROOM_KEY", process.env.AGX_ROOM_KEY],
		["the profile's roomKey", profile.roomKey],
	];
	for (const [source, value] of sources) {
		if (value === undefined || value === null) {
			continue;
		}
		const text = value.trim();
		if (text === "") {
			// The function runs more than once per process (serve resolves the key
			// for its own check and again inside resolveRoomKey); say this once
			// per source, not once per call.
			if (!emptySourceWarned.has(source)) {
				emptySourceWarned.add(source);
				warn(`An empty ${source} is ignored — resolving the room key from the next source (an empty value must not silently turn sealing off).`);
			}
			continue;
		}
		rememberSecret(text);
		return text;
	}
	return undefined;
}

/**
 * The per-room key entries the cipher is built from — the same record
 * {@link resolveRoomCipher} consumes, exposed so a caller can seed a Buzz
 * client's live keyring for gift-wrap ingestion (`giftWraps.seed`).
 */
export function resolveRoomKeyEntries(flag: string | undefined, profile: Profile, room?: string): Record<string, string> {
	const single = resolveRoomKeyText(flag, profile);
	const entries: Record<string, string> = { ...(profile.roomKeys ?? {}) };
	if (single !== undefined && room !== undefined && !(room in entries)) {
		entries[room] = single;
	}
	return entries;
}

/**
 * The client-side room cipher, keyring-aware.
 *
 * Two key sources compose:
 * - `roomKeys` (per-room, written by `agx room receive` / `agx room rotate`):
 *   the room's `h` picks the key — a client in several sealed meetings holds
 *   one key per meeting, and the deployment's other rooms learn nothing.
 * - the single key (`--room-key` / `AGX_ROOM_KEY` / the profile's `roomKey`):
 *   the deployment-wide key of the out-of-band ceremony. When a room id is
 *   known (the command names the room it acts on) and no per-room key exists
 *   for it, the single key arms THAT room — the historical behavior.
 *
 * With no keys at all the room runs UNSEALED (warned once). With keys, a
 * {@link RoomKeyring} is returned: sealing/opening picks by AAD, and a body
 * whose room the keyring does not know arrives `undecryptable`, never
 * misread. A malformed key — either kind — fails here, at load time.
 */
export function resolveRoomCipher(flag: string | undefined, profile: Profile, room?: string): RoomCipher | undefined {
	const entries = resolveRoomKeyEntries(flag, profile, room);
	const single = resolveRoomKeyText(flag, profile);
	if (Object.keys(entries).length === 0) {
		if (single === undefined) {
			if (!unsealedWarned) {
				unsealedWarned = true;
				warn(
					"No room key resolved: room bodies travel UNSEALED. Anyone who can read the relay — its operator included — can read this room. Seal it with:\n    export AGX_ROOM_KEY=<key>        (or --room-key / config set roomKey; agx room keygen makes one)",
				);
			}
			return undefined;
		}
		// The single-key path, unchanged: exactly the cipher aesRoomCipher built.
		return buildCipher(single);
	}
	if (room !== undefined && !(room in entries) && single === undefined) {
		// A room the keyring holds no key for — `room forget` dropped it, or it
		// was never armed — runs UNSEALED, warned, rather than refusing every
		// post in a room the profile never keyed.
		if (!unsealedWarned) {
			unsealedWarned = true;
			warn(`No room key in the keyring for ${room}: this room's bodies travel UNSEALED. Arm it with: agx room receive (or --room-key / AGX_ROOM_KEY)`);
		}
		return undefined;
	}
	try {
		return roomKeyringFromEntries(entries);
	} catch (error) {
		// A malformed per-room entry fails the same way a malformed single key
		// does: a named configuration error at load time, not a bare crash from
		// the keyring's decoder.
		throw configError(
			`The room encryption key is malformed: ${error instanceof Error ? error.message : String(error)}`,
			"Re-arm the room with: agx room receive (or --room-key / AGX_ROOM_KEY)\n  Or drop the entry: agx room forget <roomId>",
		);
	}
}

function buildCipher(value: string): RoomCipher {
	try {
		return aesRoomCipher(decodeRoomKey(value));
	} catch (error) {
		throw configError(
			`The room encryption key is malformed: ${error instanceof Error ? error.message : String(error)}`,
			"Generate one with: agx room keygen\n  Then give every member the same key:\n    export AGX_ROOM_KEY=<key>   (or: agx config set roomKey <key>)",
		);
	}
}

/**
 * The client-side room cipher (BYO key). Precedence: an explicit `--room-key`,
 * the `AGX_ROOM_KEY` environment variable, then the profile's `roomKey` config
 * key. The key is generated OUTSIDE Buzz and shared out-of-band with every
 * member that must read the room; it seals kind:9 bodies before they reach the
 * relay and is never sent to it, so the relay operator cannot read a sealed
 * body. A human who needs visibility gets it from an agent that holds the key,
 * reporting onward through the agent's own channels (Slack, email, …).
 *
 * Returns `undefined` when nothing is set: rooms then run in plaintext. A
 * malformed key fails here, at load time — never mid-conversation. The value
 * is remembered for redaction before anything else can print it.
 */
export function resolveRoomKey(flag: string | undefined, profile: Profile): RoomCipher | undefined {
	const value = resolveRoomKeyText(flag, profile);
	if (value === undefined) {
		// A room that runs UNSEALED on a relay someone else hosts is readable
		// by the operator and anyone else with relay read access — say so
		// once per process, so the choice is on the record.
		if (!unsealedWarned) {
			unsealedWarned = true;
			warn(
				"No room key resolved: room bodies travel UNSEALED. Anyone who can read the relay — its operator included — can read this room. Seal it with:\n    export AGX_ROOM_KEY=<key>        (or --room-key / config set roomKey; agx room keygen makes one)",
			);
		}
		return undefined;
	}
	return buildCipher(value);
}

/**
 * This profile's NIP-OA owner attestation, when minted (`agx room attest
 * --owner <profile>`): the owner authorizes THIS key to publish under its own
 * authorship, and a relay's membership gate admits the agent through its
 * owner's membership — no per-agent admission at the relay. Malformed values
 * fail here, at load time — never mid-conversation.
 */
export function resolveRoomAttestation(profile: Profile): OwnerAttestation | undefined {
	const att = profile.roomAttestation;
	if (!att) {
		return undefined;
	}
	const resolved: OwnerAttestation = { owner: att.owner, conditions: att.conditions, sig: att.sig };
	// Shape check: a corrupted config fails here with a named problem.
	if (!/^[0-9a-f]{64}$/.test(resolved.owner) || !/^[0-9a-f]{128}$/.test(resolved.sig)) {
		throw configError(
			"The profile's roomAttestation is malformed.",
			"Re-mint it: agx room attest --owner <ownerProfile>   (or clear it: agx config set roomAttestation null)",
		);
	}
	return resolved;
}

/**
 * {@link resolveRoomAttestation}, plus the signature check the client CAN do
 * before dialing: the attestation is signed for a specific agent key, so one
 * minted for another profile (or after a key change) would only fail at the
 * relay, mid-conversation. Every room path resolves the attestation through
 * this — a verification the local client can make cheaply is never left to
 * the relay alone.
 */
export function resolveVerifiedRoomAttestation(
	profile: Profile,
	agentPubkeyHex: string,
): OwnerAttestation | undefined {
	const att = resolveRoomAttestation(profile);
	if (att && !verifyOwnerAttestation(agentPubkeyHex, att)) {
		throw configError(
			"The profile's roomAttestation does not verify for this profile's key (was it minted for another profile, or has the key changed?).",
			"Re-mint it: agx room attest --owner <ownerProfile>",
		);
	}
	return att;
}

/** The room socket for this profile. When the profile runs on the tailnet
 * (`tailscale.enabled`, possibly per-run flags), the room relay is dialed
 * through the bundled tsnet SOCKS5 proxy — the same discipline the payload
 * transport uses for relays like strfry. Returns the WebSocket constructor
 * for BuzzClient's `wsImpl` (undefined = dial directly) and a `stop()` for
 * the command-scoped proxy handle. Serve reuses its transport's socket
 * instead and never calls this. */
export async function resolveRoomSocket(
	profileName: string,
	profile: Profile,
	options?: { tailscale?: boolean; withoutTailscale?: boolean },
): Promise<{ wsImpl?: BuzzClientOptions["wsImpl"]; stop(): Promise<void> }> {
	const input = tailscaleRelayProxyForProfile(profileName, profile, options);
	if (!input) {
		return { stop: async () => {} };
	}
	const handle = await resolveRelayProxy(input);
	if (!handle) {
		return { stop: async () => {} };
	}
	const wsImpl = await createProxyWebSocket(handle.url, withHandshakeTimeout(HANDSHAKE_TIMEOUT_MS));
	return { wsImpl, stop: () => handle.stop() };
}

/**
 * Connect a {@link BuzzClient} to this profile's Buzz relay. The NIP-42
 * challenge is answered inside `connect()`, so a caller that awaits it is
 * authenticated and can publish. The caller owns `client.close()`. A `key`
 * (hex or base64, `agx room keygen` shape) arms client-side room encryption:
 * every kind:9 body this client sends is sealed and every inbound one opened.
 * When `room` names the room being acted on, the profile's per-room keyring
 * (`roomKeys`, written by key share / rotation) arms THAT room; the
 * deployment-wide key arms any room without its own entry.
 */
export async function connectRoomRelay(
	profileName: string,
	signer: AgxSigner,
	options?: {
		relay?: string;
		ca?: string;
		key?: string;
		room?: string;
		wsImpl?: BuzzClientOptions["wsImpl"];
		/** The host's 1:1 transport, for live key-share ingestion (see
		 * `BuzzClientOptions.giftWraps`); omitted by the one-shot room
		 * commands, which have no transport to inject. */
		giftWrapSource?: GiftWrapSource;
		/** Called with every share decision — the host persists (the client
		 * has already applied the key to its live keyring). */
		onShare?: NonNullable<NonNullable<BuzzClientOptions["giftWraps"]>["onShare"]>;
	},
): Promise<{ client: BuzzClient; relayUrl: string }> {
	const profile = effectiveProfile(profileName);
	const relayUrl = resolveRoomRelayUrl(options?.relay, profile);
	const agentPubkey = await signer.getPublicKey();
	// An attestation that does not belong to THIS profile's key is a config
	// error: the relay would refuse it (owner ≠ signer → gate fails), and the
	// operator deserves the reason at load time, not on the first publish.
	const ownerAttestation = resolveVerifiedRoomAttestation(profile, agentPubkey);
	const giftWraps = options?.giftWrapSource
		? {
				source: options.giftWrapSource,
				allowlist: effectiveProfile(profileName).allow.map((p) => toHexPubkey(p, "allowlist entry")),
				seed: resolveRoomKeyEntries(options?.key, profile, options?.room),
				onShare: options?.onShare,
			}
		: undefined;
	const client = new BuzzClient({
		url: relayUrl,
		signer,
		reconnect: false,
		ca: loadRoomCa(options?.ca, profile),
		roomCipher: giftWraps ? undefined : resolveRoomCipher(options?.key, profile, options?.room),
		giftWraps,
		pubkey: agentPubkey,
		wsImpl: options?.wsImpl,
		ownerAttestation,
	});
	await client.connect();
	return { client, relayUrl };
}
