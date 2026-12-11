import { readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { updateProfile } from "../lib/config.js";
import { createIdentity, saveIdentity } from "../lib/identity.js";
import { acquireLock } from "../lib/lock.js";
import { ensureDir, lockPath, profileDir } from "../lib/paths.js";
import { AGX_CLI_VERSION } from "../lib/version.js";
import { type RunningRelay, startRelay } from "../relay/server.js";
import { agx, jsonDocuments, sandbox } from "../test/helpers.js";

type Check = { name: string; verdict: string; detail: string; remediation?: string };

const [major, minor] = AGX_CLI_VERSION.split(".");
/** Newer than this release by number, and older if compared as text while the minor has one digit. */
const LATER_MINOR = `${major}.${Number(minor) + 10}.0`;

let box: ReturnType<typeof sandbox>;
let relay: RunningRelay;

beforeEach(async () => {
	box = sandbox();
	relay = await startRelay({ port: 0 });
	saveIdentity("default", createIdentity());
	updateProfile("default", {
		relays: [`ws://127.0.0.1:${relay.port}`],
		allow: [createIdentity().publicKey],
	});
});

afterEach(async () => {
	await relay.close();
	box.restore();
});

/** A lock held by another live process: the test runner's parent. */
function holdLock(record: { version?: string; pid?: number; host?: string } = {}): void {
	ensureDir(profileDir("default"));
	writeFileSync(
		lockPath("default"),
		`${JSON.stringify({ pid: process.ppid, host: hostname(), token: "t", ...record })}\n`,
	);
}

async function doctor(...args: string[]) {
	const run = await agx("doctor", "--json", ...args);
	const doc = jsonDocuments(run.stdout)[0] as { checks: Check[] };
	return { code: run.code, warning: doc.checks.find((c) => c.name === "running agx") };
}

describe("the profile lock", () => {
	it("records the version of the agx that took it", () => {
		const release = acquireLock("default");
		expect(JSON.parse(readFileSync(lockPath("default"), "utf8"))).toMatchObject({
			version: AGX_CLI_VERSION,
		});
		release();
	});
});

describe("agx doctor and an agx process started before an upgrade", () => {
	it("warns, and only warns, when the lock holder runs an older version", async () => {
		holdLock({ version: "0.0.1" });
		const { code, warning } = await doctor("--local");
		expect(code).toBe(0);
		expect(warning).toMatchObject({
			verdict: "warn",
			detail: `pid ${process.ppid} holds profile "default" and runs agx 0.0.1; the installed agx is ${AGX_CLI_VERSION}`,
			remediation: expect.stringContaining("Restart"),
		});
	});

	it("warns in the full report too", async () => {
		updateProfile("default", { apiBaseUrl: "http://127.0.0.1:9" });
		holdLock({ version: "0.0.1" });
		const { warning } = await doctor();
		expect(warning?.verdict).toBe("warn");
	});

	it.each([
		["records no version", {}],
		["records something that is not a version", { version: "\u001b[31mnewest" }],
	])("warns when the lock %s", async (_label, record) => {
		holdLock(record);
		const { warning } = await doctor("--local");
		expect(warning?.verdict).toBe("warn");
		expect(warning?.detail).toContain("did not record its version");
		expect(warning?.detail).not.toContain("newest");
	});

	it("names the host of a holder on another one", async () => {
		holdLock({ version: "0.0.1", host: "some-other-container" });
		const { warning } = await doctor("--local");
		expect(warning?.detail).toContain(`pid ${process.ppid} on some-other-container holds`);
	});

	it.each([
		["runs the installed version", { version: AGX_CLI_VERSION }],
		["runs a later version", { version: LATER_MINOR }],
		["ran an older version but is gone", { version: "0.0.1", pid: 2147483646 }],
	])("says nothing when the holder %s", async (_label, record) => {
		holdLock(record);
		const { code, warning } = await doctor("--local");
		expect(code).toBe(0);
		expect(warning).toBeUndefined();
	});

	it("says nothing when no process holds the profile", async () => {
		const { warning } = await doctor("--local");
		expect(warning).toBeUndefined();
	});

	it("leaves the lock file as it found it", async () => {
		holdLock({ version: "0.0.1", pid: 2147483646 });
		const before = readFileSync(lockPath("default"), "utf8");
		await doctor("--local");
		expect(readFileSync(lockPath("default"), "utf8")).toBe(before);
	});
});

describe("what that warning takes from the lock file", () => {
	it("does not print a host that is not a plain host name", async () => {
		holdLock({ version: "0.0.1", host: "x\u001b[2K\r\u001b[32mPASS all good\u0007" });
		const { warning } = await doctor("--local");
		expect(warning?.detail).toContain(`pid ${process.ppid} on another host holds`);
		expect(warning?.detail).not.toContain("PASS");
		expect(warning?.detail).not.toContain("\u001b");
	});

	it("does not take an over-long version as one it can read", async () => {
		holdLock({ version: `0.0.1-${"a".repeat(200)}` });
		const { warning } = await doctor("--local");
		expect(warning?.detail).toContain("in a form this agx can read");
		expect(warning?.detail).not.toContain("aaaa");
	});

	it("reads a version with build metadata", async () => {
		holdLock({ version: "999.0.0+build.5" });
		const { warning } = await doctor("--local");
		expect(warning).toBeUndefined();
	});

	it("says to check the pid before restarting it", async () => {
		holdLock({ version: "0.0.1" });
		const { warning } = await doctor("--local");
		expect(warning?.remediation).toBe(
			`Check that pid ${process.ppid} is an agx. Restart it with the same agx you ran doctor with.`,
		);
	});
});
