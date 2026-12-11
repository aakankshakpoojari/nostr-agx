import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectiveProfile, updateProfile } from "./config.js";
import { sandbox } from "../test/helpers.js";
import {
	inheritTailscaleProfile,
	LocalSpawnProvider,
	spawnProfileName,
	SPAWN_EPHEMERAL_ENV,
	SPAWN_LIFELINE_ENV,
} from "./spawn-provider.js";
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
	process.stdout.write(
		"LIFELINE=" + (process.env.AGX_SPAWN_LIFELINE ?? "unset") +
		" EPHEMERAL=" + (process.env.AGX_SPAWN_EPHEMERAL ?? "unset") + "\\n",
	);
	if (process.env.FAKE_EXIT_FAST === "1") {
		process.exit(0);
	}
	process.stdout.write("watching for messages — Ctrl-C to stop\\n");
	// Lifeline-shaped: a spawned serve exits when stdin closes.
	process.stdin.resume();
	process.stdin.on("end", () => process.exit(0));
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

/** A child killed by a signal reports `signalCode`, not `exitCode`. */
function dead(child: ChildProcess): boolean {
	return (child.exitCode !== null && child.exitCode !== undefined) || child.signalCode !== null;
}

/** Poll until `condition`, for the child's asynchronous death. */
async function until(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() > deadline) {
			throw new Error("condition not met in time");
		}
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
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

/** The provider's spawn records, for asserting on the child processes. */
function records(provider: LocalSpawnProvider): { child: ChildProcess; profile: string; lifetime: string }[] {
	return (provider as unknown as {
		spawns: { child: ChildProcess; profile: string; lifetime: string }[];
	}).spawns;
}

describe("inheritTailscaleProfile", () => {
	it("copies the tailnet config and hands the credentials to the child BY ENVIRONMENT, never by file", () => {
		const base = effectiveProfile("default");
		updateProfile("parent", { tailscale: { ...base.tailscale, enabled: true, hostname: "agx-parent" } });
		saveTailscaleSecret("parent", { authKey: "tskey-auth-k123" });

		const env = inheritTailscaleProfile("parent", effectiveProfile("parent").tailscale, "spawned");

		const spawned = effectiveProfile("spawned");
		expect(spawned.tailscale.enabled).toBe(true);
		expect(spawned.tailscale.hostname).toBe("agx-parent");
		// The spawned profile holds NO copy of the secret: its serve receives
		// the key through the environment (which it resolves ahead of any
		// stored key), so a leftover profile can never keep it.
		expect(loadTailscaleSecret("spawned").authKey).toBeNull();
		expect(loadTailscaleSecret("spawned").oauthClientSecret).toBeNull();
		expect(env.AGX_TAILSCALE_AUTH_KEY).toBe("tskey-auth-k123");
		expect(env.AGX_TAILSCALE_OAUTH_CLIENT_SECRET).toBeUndefined();
		expect(loadTailscaleSecret("parent").authKey).toBe("tskey-auth-k123");
	});

	it("returns the OAuth client secret in the environment when the parent authenticates by OAuth", () => {
		const base = effectiveProfile("default");
		updateProfile("parent", {
			tailscale: { ...base.tailscale, enabled: true, authMode: "oauth", oauth: { ...base.tailscale.oauth, clientId: "k123" } },
		});
		saveTailscaleSecret("parent", { oauthClientSecret: "secsecret" });

		const env = inheritTailscaleProfile("parent", effectiveProfile("parent").tailscale, "spawned");

		expect(env.AGX_TAILSCALE_OAUTH_CLIENT_SECRET).toBe("secsecret");
		expect(env.AGX_TAILSCALE_AUTH_KEY).toBeUndefined();
		// The client id rides the copied CONFIG, not the environment.
		expect(effectiveProfile("spawned").tailscale.oauth.clientId).toBe("k123");
		expect(loadTailscaleSecret("spawned").oauthClientSecret).toBeNull();
	});

	it("is a no-op when the spawner does not use Tailscale", () => {
		const env = inheritTailscaleProfile("default", effectiveProfile("default").tailscale, "spawned");
		expect(env).toEqual({});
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
	it("deletes the spawned profile when the agent is stopped (task lifetime)", async () => {
		const cli = fakeCli();
		const provider = makeProvider(cli);
		const agent = await provider.start({ capability: "invoice.review" });
		expect(agent.npub).toBe("npub1spawnedagent");
		expect(spawnedDirs()).toHaveLength(1);

		await agent.stop();
		await until(() => dead(records(provider)[0]!.child));
		await until(() => spawnedDirs().length === 0);

		expect(spawnedDirs()).toHaveLength(0);
		rmSync(cli, { force: true });
	}, 20_000);

	it("runs every child on the lifeline: ephemeral task agents flagged, secret env, exit on stdin EOF", async () => {
		const cli = fakeCli();
		const logs: string[] = [];
		const spy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
			logs.push(args.map(String).join(" "));
		});
		const provider = makeProvider(cli);
		const agent = await provider.start({ capability: "invoice.review" });
		try {
			expect(logs.join("\n")).toContain("LIFELINE=1 EPHEMERAL=1");
			const child = records(provider)[0]!.child;

			// Simulate the spawner's death: the OS closes the pipe, the child's
			// stdin hits EOF, and the sub-agent tears itself down.
			child.stdin?.destroy();
			await until(() => dead(child));
			expect(child.signalCode ?? child.exitCode).toBe(0);
		} finally {
			spy.mockRestore();
			await agent.stop().catch(() => undefined);
			expect(spawnedDirs()).toHaveLength(0);
			rmSync(cli, { force: true });
		}
	}, 20_000);

	it("a long-lifetime agent keeps its profile but its process is still reaped by stopAll", async () => {
		const cli = fakeCli();
		const logs: string[] = [];
		const spy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
			logs.push(args.map(String).join(" "));
		});
		const provider = makeProvider(cli);
		const agent = await provider.start({ capability: "long.work", lifetime: "long" });
		try {
			expect(logs.join("\n")).toContain("EPHEMERAL=unset");
			const record = records(provider)[0]!;
			expect(record.lifetime).toBe("long");

			provider.stopAll();
			await until(() => dead(record.child));
			// The "long" agent's profile deliberately survives the reaping.
			expect(spawnedDirs()).toHaveLength(1);
			await agent.stop();
			expect(spawnedDirs()).toHaveLength(1);
		} finally {
			spy.mockRestore();
			rmSync(join(box.home, "profiles"), { recursive: true, force: true });
			rmSync(cli, { force: true });
		}
	}, 20_000);

	it("stopAllAsync deletes every task-lifetime profile after the children exit", async () => {
		const cli = fakeCli();
		const provider = makeProvider(cli);
		await provider.start({ capability: "invoice.review" });
		await provider.start({ capability: "report.build" });
		expect(spawnedDirs()).toHaveLength(2);

		await provider.stopAllAsync();
		expect(spawnedDirs()).toHaveLength(0);
		for (const record of records(provider)) {
			expect(dead(record.child)).toBe(true);
		}
		rmSync(cli, { force: true });
	}, 20_000);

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
	});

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
	});
});
