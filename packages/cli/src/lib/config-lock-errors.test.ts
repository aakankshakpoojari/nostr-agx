import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as fs from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configLockPath, withConfigLock } from "./config-lock.js";
import { getProfile, updateProfile } from "./config.js";
import { PATIENT_WAIT_MS } from "../test/config-lock-helpers.js";
import { AgxCliError } from "./errors.js";

// Only `linkSync` is replaced, so a test can make taking the lock fail in a way a real file system
// will not on demand. It does the real thing until a test says otherwise.
vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return { ...actual, linkSync: vi.fn(actual.linkSync) };
});

let home: string;
let previous: string | undefined;
const children: ChildProcess[] = [];

beforeEach(() => {
	previous = process.env.AGX_HOME;
	home = mkdtempSync(join(tmpdir(), "agx-config-lock-errors-"));
	process.env.AGX_HOME = home;
});

afterEach(() => {
	for (const child of children.splice(0)) {
		child.kill("SIGKILL");
	}
	vi.mocked(fs.linkSync).mockReset();
	if (previous === undefined) {
		delete process.env.AGX_HOME;
	} else {
		process.env.AGX_HOME = previous;
	}
	rmSync(home, { recursive: true, force: true });
});

function linkFailsWith(code: string): void {
	vi.mocked(fs.linkSync).mockImplementation(() => {
		throw Object.assign(new Error(`${code}: link failed`), { code });
	});
}

// EPERM is not in this list: Linux vfat gives it for "no hard links", and that case has its own tests below.
describe("taking the config lock when the file system refuses the link", () => {
	it.each(["EACCES", "ENOSPC", "EIO"])("raises the %s error as it is, and does not wait for the lock", (code) => {
		linkFailsWith(code);
		let ran = false;
		let error: unknown;
		try {
			withConfigLock(
				() => {
					ran = true;
				},
				{ waitMs: 300 },
			);
		} catch (caught) {
			error = caught;
		}
		expect(ran).toBe(false);
		// The real error, not the "another agx command has been writing" refusal.
		expect(error).not.toBeInstanceOf(AgxCliError);
		expect((error as NodeJS.ErrnoException).code).toBe(code);
		// No temp file left behind, and no lock.
		expect(readdirSync(home).filter((name) => name.startsWith("config.json.lock"))).toEqual([]);
	});

	it("still takes the lock normally once the file system works again", () => {
		linkFailsWith("EACCES");
		expect(() => withConfigLock(() => "ran", { waitMs: 300 })).toThrow();
		vi.mocked(fs.linkSync).mockReset();
		expect(withConfigLock(() => "ran", { waitMs: PATIENT_WAIT_MS })).toBe("ran");
		expect(existsSync(configLockPath())).toBe(false);
	});
});

/** A process that stays alive for the test, so its pid is a real, live holder. */
function liveProcess(): number {
	const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
	children.push(child);
	if (child.pid === undefined) {
		throw new Error("could not start a helper process");
	}
	return child.pid;
}

/** The pid of a process that has already exited. */
function deadPid(): number {
	const run = spawnSync(process.execPath, ["-e", ""]);
	if (run.pid === undefined) {
		throw new Error("could not start a helper process");
	}
	return run.pid;
}

const lockFiles = (): string[] => readdirSync(home).filter((name) => name.startsWith("config.json.lock"));

// FAT, exFAT and some network mounts cannot make hard links. `link` then fails with ENOTSUP (macOS and
// others), EPERM (Linux vfat), EOPNOTSUPP or ENOSYS. The lock is the same lock there: only the way the
// file is created differs, and the exclusion must be the same.
describe("taking the config lock on a file system that cannot make hard links", () => {
	it.each(["ENOTSUP", "EPERM", "EOPNOTSUPP", "ENOSYS"])(
		"takes the lock, runs the function and lets go when link fails with %s",
		(code) => {
			linkFailsWith(code);
			const holder = withConfigLock(() => JSON.parse(readFileSync(configLockPath(), "utf8")) as { pid: number }, {
				waitMs: PATIENT_WAIT_MS,
			});
			// While the function ran the lock file was there and named this process.
			expect(holder.pid).toBe(process.pid);
			expect(lockFiles()).toEqual([]);
		},
	);

	it("still keeps a live holder out: it waits, refuses after the wait, never runs, and leaves the holder's lock alone", () => {
		linkFailsWith("ENOTSUP");
		const theirs = { pid: liveProcess(), host: hostname(), token: "theirs" };
		writeFileSync(configLockPath(), `${JSON.stringify(theirs)}\n`);
		let ran = false;
		let error: unknown;
		try {
			withConfigLock(
				() => {
					ran = true;
				},
				{ waitMs: 300 },
			);
		} catch (caught) {
			error = caught;
		}
		expect(ran).toBe(false);
		expect(error).toBeInstanceOf(AgxCliError);
		expect((error as AgxCliError).message).toMatch(/config lock/i);
		expect(JSON.parse(readFileSync(configLockPath(), "utf8"))).toEqual(theirs);
		expect(lockFiles()).toEqual(["config.json.lock"]);
	});

	it("lets updateProfile store a change, which is what config set, identity allow and login do", () => {
		linkFailsWith("ENOTSUP");
		updateProfile("default", { orgSlug: "acme" });
		updateProfile("default", (profile) => ({ allow: [...profile.allow, "a".repeat(64)] }));
		expect(getProfile("default")).toMatchObject({ orgSlug: "acme", allow: ["a".repeat(64)] });
		expect(lockFiles()).toEqual([]);
	});

	it("takes the lock over from a holder that has exited", () => {
		linkFailsWith("ENOTSUP");
		writeFileSync(configLockPath(), `${JSON.stringify({ pid: deadPid(), host: hostname(), token: "gone" })}\n`);
		expect(withConfigLock(() => "ran", { waitMs: PATIENT_WAIT_MS })).toBe("ran");
		expect(lockFiles()).toEqual([]);
	});

	it("does not take the lock while another process is still writing its record into a lock it just created", () => {
		linkFailsWith("ENOTSUP");
		// The lock file exists and is still empty: the process that created it has not written its record yet.
		writeFileSync(configLockPath(), "");
		let ran = false;
		expect(() =>
			withConfigLock(
				() => {
					ran = true;
				},
				{ waitMs: 300 },
			),
		).toThrow(/config lock/i);
		expect(ran).toBe(false);
		expect(lockFiles()).toEqual(["config.json.lock"]);
	});
});
