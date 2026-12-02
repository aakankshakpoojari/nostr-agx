import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effectiveProfile, updateProfile } from "./config.js";
import { sandbox } from "../test/helpers.js";
import { inheritTailscaleProfile, LocalSpawnProvider, spawnProfileName } from "./spawn-provider.js";
import { loadTailscaleSecret, saveTailscaleSecret } from "./tailscale/credentials.js";

// `loadIdentityFile` is stubbed so the provider can be driven by a FAKE cli
// script (below): the real one would need a built dist/ and relays. The fake
// mimics the real CLI's side effects — `identity new` creates the profile dir
// and identity.json, `serve` prints the readiness marker and stays up.
vi.mock("./identity.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./identity.js")>();
	return {
		...actual,
		loadIdentityFile: () => ({
			version: 1,
			secretKeyHex: "aa".repeat(32),
			publicKey: "b".repeat(64),
			npub: "npub1spawnedagent",
			createdAt: new Date(0).toISOString(),
			source: "generated",
		}),
	};
});

let box: ReturnType<typeof sandbox>;
beforeEach(() => {
	box = sandbox();
});
afterEach(() => box.restore());

const FAKE_CLI = `
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
const fail = process.env.FAKE_FAIL ?? "";
if (fail && args.includes(fail)) {
	process.exit(1);
}
if (args.includes("identity") && args.includes("new")) {
	const name = args[args.indexOf("--profile") + 1];
	const dir = join(process.env.AGX_HOME ?? ".", "profiles", name);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "identity.json"), "{}");
	process.exit(0);
}
if (args.includes("serve")) {
	if (process.env.FAKE_EXIT_FAST === "1") {
		process.stdout.write("booting\\n");
		process.exit(0);
	}
	process.stdout.write("watching for messages — Ctrl-C to stop\\n");
	setInterval(() => {}, 1_000);
} else {
	process.exit(0);
}
`;

function fakeCli(): string {
	const path = join(tmpdir(), `fake-agx-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}.mjs`);
	writeFileSync(path, FAKE_CLI);
	return path;
}

/** The sandbox's spawn-* profile directories. */
function spawnedDirs(): string[] {
	const profiles = join(box.home, "profiles");
	if (!existsSync(profiles)) {
		return [];
	}
	return readdirSync(profiles).filter((name) => name.startsWith("spawn-"));
}

function makeProvider(cliPath: string, options: Partial<ConstructorParameters<typeof LocalSpawnProvider>[0]> = {}): LocalSpawnProvider {
	return new LocalSpawnProvider({
		cliPath,
		parentProfile: "parent",
		parentNpub: "c".repeat(64),
		relays: ["ws://127.0.0.1:59999"],
		...options,
	});
}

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

describe("spawnProfileName", () => {
	it("slugs the capability and is safe as a directory name", () => {
		expect(spawnProfileName("invoice.review", "m5x2")).toBe("spawn-invoice-review-m5x2");
	});
});

describe("LocalSpawnProvider cleanup", () => {
	it("deletes the spawned profile and kills the child when the readiness check fails", async () => {
		const cli = fakeCli();
		const provider = makeProvider(cli, { readyMarker: "never-appears" });
		// The fake serve exits immediately after printing something that is not
		// the marker, which trips the exited-before-ready path.
		process.env.FAKE_EXIT_FAST = "1";
		try {
			await expect(provider.start({ capability: "broken.task" })).rejects.toThrow(/exited before it was ready/);
		} finally {
			delete process.env.FAKE_EXIT_FAST;
		}
		expect(spawnedDirs()).toHaveLength(0);
		rmSync(cli, { force: true });
	}, 20_000);

	it("deletes the spawned profile when a setup step fails", async () => {
		const cli = fakeCli();
		const provider = makeProvider(cli);
		// `identity new` creates the profile dir; the next CLI step fails.
		process.env.FAKE_FAIL = "config";
		try {
			await expect(provider.start({ capability: "invoice.review" })).rejects.toThrow(/agx config set .*failed for the spawned profile/);
		} finally {
			delete process.env.FAKE_FAIL;
		}
		expect(spawnedDirs()).toHaveLength(0);
		rmSync(cli, { force: true });
	}, 20_000);
});
