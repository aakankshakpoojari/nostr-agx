import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { effectiveProfile, updateProfile } from "./config.js";
import { sandbox } from "../test/helpers.js";
import { inheritTailscaleProfile } from "./spawn-provider.js";
import { loadTailscaleSecret, saveTailscaleSecret } from "./tailscale/credentials.js";

let box: ReturnType<typeof sandbox>;
beforeEach(() => {
	box = sandbox();
});
afterEach(() => box.restore());

describe("inheritTailscaleProfile", () => {
	it("copies the tailnet config and a COPY of the stored credentials", () => {
		const base = effectiveProfile("default");
		updateProfile("parent", { tailscale: { ...base.tailscale, enabled: true, hostname: "agx-parent" } });
		saveTailscaleSecret("parent", { authKey: "tskey-auth-k123" });

		inheritTailscaleProfile("parent", effectiveProfile("parent").tailscale, "spawned");

		const spawned = effectiveProfile("spawned");
		expect(spawned.tailscale.enabled).toBe(true);
		expect(spawned.tailscale.hostname).toBe("agx-parent");
		// The spawned profile holds its own copy: its serve never reads the
		// parent's secret store.
		expect(loadTailscaleSecret("spawned").authKey).toBe("tskey-auth-k123");
		expect(loadTailscaleSecret("parent").authKey).toBe("tskey-auth-k123");
	});

	it("is a no-op when the spawner does not use Tailscale", () => {
		inheritTailscaleProfile("default", effectiveProfile("default").tailscale, "spawned");
		expect(effectiveProfile("spawned").tailscale.enabled).toBe(false);
		expect(loadTailscaleSecret("spawned").authKey).toBeNull();
	});
});
