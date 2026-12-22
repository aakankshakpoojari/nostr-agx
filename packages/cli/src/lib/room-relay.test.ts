import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mintOwnerAttestation } from "@nostr-agx/buzz";
import { type Profile, effectiveProfile, updateProfile } from "./config.js";
import { resolveRoomEvents, resolveRoomKey, resolveRoomKeyText, resolveRoomSocket, resolveVerifiedRoomAttestation } from "./room-relay.js";
import { setTailscaleStarterForTests } from "./tailscale/index.js";
import { sandbox } from "../test/helpers.js";

/**
 * The room relay's local resolution: the client-side room key's precedence
 * (`--room-key`, then `AGX_ROOM_KEY`, then the profile's `roomKey`) and the
 * guarantee that a malformed key fails at load time, loudly, never
 * mid-room-conversation — plus the room events filter and the tailnet socket
 * dialing.
 */

let home: ReturnType<typeof sandbox>;
beforeEach(() => {
	home = sandbox();
});
afterEach(() => {
	delete process.env.AGX_ROOM_KEY;
	delete process.env.AGX_ROOM_EVENTS;
	home.restore();
});

const HEX = "ab".repeat(32); // 32 bytes as 64 hex characters
const BASE64 = Buffer.from(new Uint8Array(32).fill(7)).toString("base64");

describe("resolveRoomKeyText", () => {
	it("resolves the same precedence as resolveRoomKey, as the raw text the spawn provider carries to the child's environment", () => {
		const profileKey = "44".repeat(32);
		// Flag wins.
		process.env.AGX_ROOM_KEY = "55".repeat(32);
		expect(resolveRoomKeyText("66".repeat(32), { roomKey: profileKey } as Profile)).toBe("66".repeat(32));
		// Then the env.
		expect(resolveRoomKeyText(undefined, { roomKey: profileKey } as Profile)).toBe("55".repeat(32));
		// Then the profile — the case that previously left a spawned agent
		// unsealed: no flag, no env, only the stored key.
		delete process.env.AGX_ROOM_KEY;
		expect(resolveRoomKeyText(undefined, { roomKey: profileKey } as Profile)).toBe(profileKey);
		// Nothing set: undefined, and the provider hands the child nothing.
		expect(resolveRoomKeyText(undefined, { roomKey: null } as Profile)).toBeUndefined();
	});

	it("an EMPTY value falls through to the next source instead of turning sealing off", () => {
		const profileKey = "77".repeat(32);
		// `AGX_ROOM_KEY=` (an exported-but-unset var, e.g. from a .env) is
		// ignored with a warning — a real stored key still resolves.
		process.env.AGX_ROOM_KEY = "";
		expect(resolveRoomKeyText(undefined, { roomKey: profileKey } as Profile)).toBe(profileKey);
		expect(resolveRoomKey(undefined, { roomKey: profileKey } as Profile)).toBeDefined();
		// An empty flag falls through the same way.
		expect(resolveRoomKeyText("", { roomKey: profileKey } as Profile)).toBe(profileKey);
		// Empty EVERYWHERE: undefined (unsealed, and warned about) — never "".
		delete process.env.AGX_ROOM_KEY;
		expect(resolveRoomKeyText(undefined, { roomKey: null } as Profile)).toBeUndefined();
	});

	it("trims surrounding whitespace instead of sealing with a padded key", () => {
		process.env.AGX_ROOM_KEY = `  ${HEX}\n`;
		expect(resolveRoomKeyText(undefined, { roomKey: null } as Profile)).toBe(HEX);
	});
});

describe("resolveRoomKey", () => {
	it("returns undefined when nothing is set — rooms run in plaintext", () => {
		expect(resolveRoomKey(undefined, { roomKey: null } as Profile)).toBeUndefined();
	});

	it("the flag wins over AGX_ROOM_KEY, which wins over the profile", () => {
		const flagKey = "11".repeat(32);
		const envKey = "22".repeat(32);
		const profileKey = "33".repeat(32);
		const profile = { roomKey: profileKey } as Profile;

		// All three set, no flag: env wins.
		process.env.AGX_ROOM_KEY = envKey;
		const flagCipher = resolveRoomKey(flagKey, profile);
		const envCipher = resolveRoomKey(undefined, profile);
		delete process.env.AGX_ROOM_KEY;
		// Nothing set but the profile: the stored key resolves.
		const profileCipher = resolveRoomKey(undefined, profile);

		const sealedForFlag = flagCipher!.encrypt("x", "h");
		const sealedForEnv = envCipher!.encrypt("x", "h");
		const sealedForProfile = profileCipher!.encrypt("x", "h");

		// Each source's cipher opens its own body...
		expect(flagCipher!.decrypt(sealedForFlag, "h")).toBe("x");
		expect(envCipher!.decrypt(sealedForEnv, "h")).toBe("x");
		expect(profileCipher!.decrypt(sealedForProfile, "h")).toBe("x");
		// ...and only its own — three different keys resolved from the three
		// sources, in the documented precedence order.
		expect(() => envCipher!.decrypt(sealedForFlag, "h")).toThrow();
		expect(() => profileCipher!.decrypt(sealedForEnv, "h")).toThrow();
	});

	it("reads AGX_ROOM_KEY when no flag is given", () => {
		process.env.AGX_ROOM_KEY = HEX;
		const cipher = resolveRoomKey(undefined, { roomKey: null } as Profile);
		expect(cipher).toBeDefined();
		expect(cipher!.decrypt(cipher!.encrypt("hello", "room"), "room")).toBe("hello");
	});

	it("falls back to the profile's stored roomKey, hex or base64", () => {
		expect(resolveRoomKey(undefined, { roomKey: HEX } as Profile)).toBeDefined();
		expect(resolveRoomKey(undefined, { roomKey: BASE64 } as Profile)).toBeDefined();
	});

	it("rejects a malformed key at load time, with the fix spelled out", () => {
		expect(() => resolveRoomKey(undefined, { roomKey: "not-a-key" } as Profile)).toThrow(
			/room key is 32 random bytes/,
		);
		expect(() => resolveRoomKey("deadbeef", { roomKey: null } as Profile)).toThrow(
			/room key is 32 random bytes/,
		);
	});
});

describe("resolveRoomEvents", () => {
	it("defaults to all — the room is the full log", () => {
		expect(resolveRoomEvents(undefined, effectiveProfile("default"))).toBe("all");
	});

	it("the flag wins over the env, which wins over the profile config", () => {
		updateProfile("default", { roomEvents: "status" });
		const profile = effectiveProfile("default");
		process.env.AGX_ROOM_EVENTS = "all";
		try {
			expect(resolveRoomEvents(undefined, profile)).toBe("all");
			expect(resolveRoomEvents("status", profile)).toBe("status");
		} finally {
			delete process.env.AGX_ROOM_EVENTS;
		}
	});

	it("an unknown filter is a config error naming the valid ones", () => {
		expect(() => resolveRoomEvents("verbose", effectiveProfile("default"))).toThrow(/room events filter/);
	});
});

describe("resolveRoomSocket", () => {
	let box: ReturnType<typeof sandbox>;
	let restoreStarter: (() => void) | null = null;

	beforeEach(() => {
		box = sandbox();
	});
	afterEach(() => {
		restoreStarter?.();
		restoreStarter = null;
		box.restore();
	});

	it("dials nothing when the profile does not opt in", async () => {
		const { wsImpl, stop } = await resolveRoomSocket("default", effectiveProfile("default"));
		expect(wsImpl).toBeUndefined();
		await stop();
	});

	it("returns a proxied WebSocket constructor when the tailnet is on", async () => {
		process.env.AGX_TAILSCALE_AUTH_KEY = "tskey-auth-k1234567890CNTRL-abcdefghijklmnop";
		restoreStarter = setTailscaleStarterForTests(async () => ({
			url: "socks5h://127.0.0.1:49153",
			stop: async () => {},
		}));
		const base = effectiveProfile("default");
		const profile = { ...base, tailscale: { ...base.tailscale, enabled: true } };
		const { wsImpl, stop } = await resolveRoomSocket("default", profile);
		expect(typeof wsImpl).toBe("function");
		await stop();
	});

	it("respects --without-tailscale for the run", async () => {
		process.env.AGX_TAILSCALE_AUTH_KEY = "tskey-auth-k1234567890CNTRL-abcdefghijklmnop";
		restoreStarter = setTailscaleStarterForTests(async () => ({
			url: "socks5h://127.0.0.1:49153",
			stop: async () => {},
		}));
		const base = effectiveProfile("default");
		const profile = { ...base, tailscale: { ...base.tailscale, enabled: true } };
		const { wsImpl } = await resolveRoomSocket("default", profile, { withoutTailscale: true });
		expect(wsImpl).toBeUndefined();
	});
});

describe("resolveVerifiedRoomAttestation", () => {
	const agent = "11".repeat(32);
	const ownerSecret = "22".repeat(32);

	it("accepts an attestation minted for THIS profile's key", () => {
		const att = mintOwnerAttestation(agent, ownerSecret, "kind=9");
		expect(resolveVerifiedRoomAttestation({ roomAttestation: att } as Profile, agent)).toEqual(att);
	});

	it("refuses one minted for another profile's key, with the re-mint remediation", () => {
		const att = mintOwnerAttestation("33".repeat(32), ownerSecret);
		expect(() => resolveVerifiedRoomAttestation({ roomAttestation: att } as Profile, agent)).toThrow(
			/does not verify for this profile's key/,
		);
	});

	it("a profile without an attestation resolves to undefined", () => {
		expect(resolveVerifiedRoomAttestation({ roomAttestation: null } as Profile, agent)).toBeUndefined();
	});
});
