import { randomUUID } from "node:crypto";
import { existsSync, linkSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { AgxCliError, EXIT, type ExitCode } from "./errors.js";
import { ensureDir, lockPath, profileDir } from "./paths.js";
import { AGX_CLI_VERSION } from "./version.js";

/** The holder refreshes the lock file's mtime this often... */
export const LOCK_HEARTBEAT_MS = 10_000;
/** ...and a lock from another host counts as abandoned after this long without a refresh. */
export const LOCK_STALE_MS = 60_000;

/** Another live process holds the profile lock. */
export class LockHeldError extends AgxCliError {}

interface LockRecord {
	pid: number;
	host: string;
	token: string;
	/** The CLI version that took the lock; absent from locks written before it was recorded. */
	version?: string;
}

/** Anything else in the file's `version` is ignored, so it is never printed. */
const RELEASE_VERSION = /^\d{1,9}\.\d{1,9}\.\d{1,9}([-+][0-9A-Za-z.+-]{1,64})?$/;

function readRecord(path: string): LockRecord | null {
	try {
		const text = readFileSync(path, "utf8").trim();
		const parsed: unknown = text.startsWith("{") ? JSON.parse(text) : { pid: Number(text) };
		const { pid, host, token, version } = parsed as Partial<LockRecord>;
		// An empty or torn file reads as pid 0 or NaN; `kill(0, 0)` would call that "alive".
		if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
			return null;
		}
		return {
			pid,
			host: typeof host === "string" ? host : "",
			token: typeof token === "string" ? token : "",
			version: typeof version === "string" && RELEASE_VERSION.test(version) ? version : undefined,
		};
	} catch {
		return null;
	}
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM: the process exists but belongs to someone else.
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/**
 * Whether the file names a live holder. On this host the pid decides: another live
 * process holds it, and our own pid in an old file is a previous life of this process
 * (pids repeat after a restart, notably pid 1 in containers). From another host,
 * where a pid means nothing, only a recent heartbeat counts: that is what keeps two
 * containers sharing one AGX_HOME from both writing.
 */
function heldByLiveOwner(path: string, record: LockRecord | null): boolean {
	if (record === null) {
		return false;
	}
	if (record.host === "" || record.host === hostname()) {
		return record.pid !== process.pid && isAlive(record.pid);
	}
	try {
		return Date.now() - statSync(path).mtimeMs < LOCK_STALE_MS;
	} catch {
		return false;
	}
}

/** The live process holding the profile lock, if any. Only reads: never takes or clears the lock. */
export function liveLockHolder(profile: string): Omit<LockRecord, "token"> | null {
	const path = lockPath(profile);
	const record = readRecord(path);
	if (record === null || !heldByLiveOwner(path, record)) {
		return null;
	}
	return { pid: record.pid, host: record.host, version: record.version };
}

function sameRecord(a: LockRecord | null, b: LockRecord | null): boolean {
	return a === null || b === null ? a === b : a.pid === b.pid && a.host === b.host && a.token === b.token;
}

/**
 * Remove a lock we judged abandoned. The rename is atomic, so only one process
 * gets the file; it then checks that it is still the record it judged. If a faster
 * process already took the lock and we grabbed that fresh one, we put it back.
 */
export function clearAbandoned(path: string, judged: LockRecord | null): void {
	const trash = `${path}.stale.${process.pid}.${randomUUID().slice(0, 8)}`;
	try {
		renameSync(path, trash);
	} catch {
		return;
	}
	try {
		if (!sameRecord(judged, readRecord(trash))) {
			try {
				linkSync(trash, path);
			} catch {
				// Someone else holds it now; the holder we displaced finds out on its next heartbeat.
			}
		}
	} finally {
		rmSync(trash, { force: true });
	}
}

function lostLock(): never {
	process.stderr.write("agx: lost the profile lock to another process; stopping so two writers do not overwrite each other.\n");
	process.exit(EXIT.generic);
}

/**
 * Per-profile single-writer lock shared by `agx serve`, `agx inbox`, `agx wait` and `agx ui`.
 * `onLost` runs if another process ends up holding the lock; the default exits.
 */
export function acquireLock(
	profile: string,
	exitCode: ExitCode = EXIT.config,
	onLost: () => void = lostLock,
): () => void {
	const path = lockPath(profile);
	ensureDir(profileDir(profile));
	const token = randomUUID();
	const mine = `${path}.${process.pid}.${token.slice(0, 8)}`;
	const record: LockRecord = { pid: process.pid, host: hostname(), token, version: AGX_CLI_VERSION };
	writeFileSync(mine, `${JSON.stringify(record)}\n`, { mode: 0o600 });
	try {
		for (let attempt = 0; attempt < 3; attempt += 1) {
			try {
				// A hard link is created whole or not at all, so no one ever sees a half-written lock.
				linkSync(mine, path);
				// A clearer that judged an older record may have removed this link already.
				if (readRecord(path)?.token === token) {
					return startHeartbeat(path, token, onLost);
				}
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
					throw error;
				}
			}
			const holder = existsSync(path) ? readRecord(path) : null;
			if (holder !== null && heldByLiveOwner(path, holder)) {
				throw new LockHeldError(
					`Another \`agx serve\`, \`agx inbox\`, \`agx wait\` or \`agx ui\` is already running for profile "${profile}" (pid ${holder.pid}${holder.host && holder.host !== hostname() ? ` on ${holder.host}` : ""}).`,
					{
						exitCode,
						remediation:
							"The seen-store and message store are single-writer, so only one may run per profile. Stop the other one, or use a second profile:\n    agx serve --profile other",
					},
				);
			}
			// Abandoned: a crashed run, an empty file, or an old life of this pid.
			clearAbandoned(path, holder);
		}
		throw new AgxCliError(`Could not take the lock for profile "${profile}".`, { exitCode });
	} finally {
		rmSync(mine, { force: true });
	}
}

/** Like `acquireLock`, but returns null instead of throwing when a live process holds it. */
export function tryAcquireLock(profile: string, onLost?: () => void): (() => void) | null {
	try {
		return acquireLock(profile, EXIT.generic, onLost);
	} catch (error) {
		if (error instanceof LockHeldError) {
			return null;
		}
		throw error;
	}
}

/** Keep the lock fresh for hosts that cannot see our pid; the returned function releases it. */
function startHeartbeat(path: string, token: string, onLost: () => void): () => void {
	const ours = (): boolean => readRecord(path)?.token === token;
	let released = false;
	let checking = false;
	const timer = setInterval(() => {
		if (!ours()) {
			// A clearer may have the file out for a moment, or a read may have failed: look
			// again before giving up, and keep beating until then.
			if (!checking) {
				checking = true;
				setTimeout(() => {
					checking = false;
					if (!released && !ours()) {
						clearInterval(timer);
						onLost();
					}
				}, 200).unref();
			}
			return;
		}
		try {
			const now = new Date();
			utimesSync(path, now, now);
		} catch {
			// The file is gone; the next tick looks again.
		}
	}, LOCK_HEARTBEAT_MS);
	timer.unref();
	return () => {
		released = true;
		clearInterval(timer);
		// Only remove the lock if it is still ours.
		if (ours()) {
			rmSync(path, { force: true });
		}
	};
}
