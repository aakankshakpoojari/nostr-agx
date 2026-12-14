import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Profile, effectiveProfile, updateProfile } from "./config.js";
import { resolveRoomEvents, resolveRoomSocket } from "./room-relay.js";
import { setRuntimeForTests } from "./runtime.js";
import { sandbox } from "../test/helpers.js";
import { setTailscaleStarterForTests } from "./tailscale/index.js";

let home: ReturnType<typeof sandbox>;
beforeEach(() => {
	home = sandbox();
});
afterEach(() => home.restore());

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
