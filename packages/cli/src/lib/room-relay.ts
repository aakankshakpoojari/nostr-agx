import { BuzzClient, type BuzzClientOptions, type TlsCa } from "@nostr-agx/buzz";
import { createProxyWebSocket, resolveRelayProxy } from "@nostr-agx/nostr";
import type { AgxSigner } from "@nostr-agx/nostr";
import { existsSync, readFileSync } from "node:fs";
import { type Profile, effectiveProfile } from "./config.js";
import { configError } from "./errors.js";
import type { RoomEvents } from "./room-reporter.js";
import { HANDSHAKE_TIMEOUT_MS, withHandshakeTimeout } from "./transport.js";
import { tailscaleRelayProxyForProfile } from "./tailscale/index.js";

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
 * authenticated and can publish. The caller owns `client.close()`.
 */
export async function connectRoomRelay(
	profileName: string,
	signer: AgxSigner,
	options?: { relay?: string; ca?: string; wsImpl?: BuzzClientOptions["wsImpl"] },
): Promise<{ client: BuzzClient; relayUrl: string }> {
	const profile = effectiveProfile(profileName);
	const relayUrl = resolveRoomRelayUrl(options?.relay, profile);
	const client = new BuzzClient({
		url: relayUrl,
		signer,
		reconnect: false,
		ca: loadRoomCa(options?.ca, profile),
		wsImpl: options?.wsImpl,
	});
	await client.connect();
	return { client, relayUrl };
}
