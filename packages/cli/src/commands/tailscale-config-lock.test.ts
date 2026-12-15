import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getProfile } from "../lib/config.js";
import { configPath, tailscaleSecretsPath } from "../lib/paths.js";
import { setStdinForTests } from "../lib/stdin.js";
import {
	configLockFile,
	type HeldConfigLock,
	holdConfigLockUntilSomeoneWaits,
	PATIENT_TEST_MS,
} from "../test/config-lock-helpers.js";
import { agx, sandbox } from "../test/helpers.js";

// `agx tailscale enable` fills every setting it was not given from the stored profile. That profile has to
// be read once the config lock is held: a value another command stored while this one waited for the lock
// is then kept, not overwritten with the copy read earlier. (The state directory and the other two commands
// are covered in `tailscale.test.ts`.)

let box: ReturnType<typeof sandbox>;
let held: HeldConfigLock | undefined;
let owner: ChildProcess | undefined;

beforeEach(() => {
	box = sandbox();
	delete process.env.TS_AUTHKEY;
});

afterEach(() => {
	held?.child.kill("SIGKILL");
	held = undefined;
	owner?.kill("SIGKILL");
	owner = undefined;
	box.restore();
});

/** A stored profile to start from, made by `enable` itself. Nothing is started (`--no-up`). */
async function storedProfile(): Promise<void> {
	const run = await agx("tailscale", "enable", "--no-up");
	expect(run.code, run.stderr).toBe(0);
}

describe("agx tailscale enable while another agx command is writing config.json", () => {
	it("keeps a hostname another command stored while it waited for the lock, when no hostname is given", async () => {
		await storedProfile();
		held = await holdConfigLockUntilSomeoneWaits('c.profiles.default.tailscale.hostname = "agx-from-another";');

		const run = await agx("tailscale", "enable", "--no-up");

		expect(run.code, run.stderr).toBe(0);
		expect(await held.sawWaiter).toBe(true);
		expect(getProfile("default").tailscale).toMatchObject({ enabled: true, hostname: "agx-from-another" });
	}, PATIENT_TEST_MS);

	it("keeps the OAuth settings another command stored while it waited for the lock, when only the token URL is given", async () => {
		await storedProfile();
		held = await holdConfigLockUntilSomeoneWaits(
			[
				"const o = c.profiles.default.tailscale.oauth;",
				'o.clientId = "id-from-another"; o.scope = "scope-from-another"; o.tailnet = "tailnet-from-another";',
				'o.apiBaseUrl = "https://api.example.test/v2"; o.tags = ["tag:from-another"];',
			].join(" "),
		);

		const run = await agx("tailscale", "enable", "--no-up", "--oauth-url", "https://auth.example.test/token");

		expect(run.code, run.stderr).toBe(0);
		expect(await held.sawWaiter).toBe(true);
		expect(getProfile("default").tailscale).toMatchObject({
			enabled: true,
			authMode: "oauth",
			oauth: {
				tokenUrl: "https://auth.example.test/token",
				clientId: "id-from-another",
				scope: "scope-from-another",
				tailnet: "tailnet-from-another",
				apiBaseUrl: "https://api.example.test/v2",
				tags: ["tag:from-another"],
			},
		});
	}, PATIENT_TEST_MS);
});

// `disable --forget` deletes the stored Tailscale secret and switches the profile off. If the profile cannot
// be changed (config.json is not valid, or another command keeps the config lock), nothing may be deleted:
// the profile would still be switched on, with the secret it needs gone.
describe("agx tailscale disable --forget when the profile cannot be changed", () => {
	const KEY = "tskey-auth-k1234567890CNTRL-abcdefghijklmnop";

	/** An enabled profile with a stored auth key. Nothing is started (`--no-up`). */
	async function enabledWithKey(): Promise<string> {
		const restore = setStdinForTests(KEY);
		try {
			const run = await agx("tailscale", "enable", "--auth-key-stdin", "--no-up");
			expect(run.code, run.stderr).toBe(0);
		} finally {
			restore();
		}
		expect(existsSync(tailscaleSecretsPath("default"))).toBe(true);
		return readFileSync(tailscaleSecretsPath("default"), "utf8");
	}

	it("keeps the stored secret when config.json is not valid JSON and the profile is named on the command line", async () => {
		const secret = await enabledWithKey();
		writeFileSync(configPath(), "{ this is not json");

		// Without -p the command reads config.json first, to find the active profile, and stops there.
		const run = await agx("-p", "default", "tailscale", "disable", "--forget");

		expect(run.code).toBe(3);
		expect(existsSync(tailscaleSecretsPath("default"))).toBe(true);
		expect(readFileSync(tailscaleSecretsPath("default"), "utf8")).toBe(secret);
	});

	it("keeps the stored secret, and the profile switched on, when the config lock cannot be taken", async () => {
		const secret = await enabledWithKey();
		// Another agx command that is alive and never lets go.
		owner = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
		writeFileSync(configLockFile(), `${JSON.stringify({ pid: owner.pid, host: hostname(), token: "other-writer" })}\n`);

		const run = await agx("tailscale", "disable", "--forget");

		expect(run.code).toBe(3);
		expect(run.stderr).toMatch(/config lock/i);
		expect(readFileSync(tailscaleSecretsPath("default"), "utf8")).toBe(secret);
		expect(getProfile("default").tailscale.enabled).toBe(true);
	}, PATIENT_TEST_MS);

	it("still switches the profile off and removes the secret when nothing is in the way", async () => {
		await enabledWithKey();

		const run = await agx("tailscale", "disable", "--forget");

		expect(run.code, run.stderr).toBe(0);
		expect(existsSync(tailscaleSecretsPath("default"))).toBe(false);
		expect(getProfile("default").tailscale.enabled).toBe(false);
	});
});
