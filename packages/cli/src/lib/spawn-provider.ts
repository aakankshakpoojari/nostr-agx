import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { SpawnedAgent, SpawnProvider } from "./activity.js";
import { updateProfile, type Profile } from "./config.js";
import { loadIdentityFile } from "./identity.js";
import { profileDir } from "./paths.js";
import { loadTailscaleSecret } from "./tailscale/credentials.js";

/**
 * The CLI's own {@link SpawnProvider}: mints a throwaway profile under the
 * serve's `AGX_HOME`, starts a `serve` child for the requested capability, and
 * tears both down again. This is a HOST capability — spawning an agent means
 * identity + process, which never crosses the wire — and it is opt-in:
 * `agx serve --spawn-new` (optionally `--spawn-handler <module>` for the
 * template the sub-agents run; without one they answer the capability with
 * serve's built-in stand-in).
 *
 * Trust: the spawned agent allowlists exactly ONE peer — the profile that
 * spawned it. Default deny is inherited, not opened up.
 *
 * Lifecycle: a spawned agent never outlives its spawner, whatever kills the
 * spawner. Two mechanisms, because no single one covers everything:
 *
 * 1. The LIFELINE. The child's stdin is a pipe the spawner holds open and
 *    never writes to (flagged `AGX_SPAWN_LIFELINE=1`). When the spawner dies —
 *    cleanly, or `kill -9`, or a crash — the OS closes the pipe, the child's
 *    stdin hits EOF, and the child exits through serve's normal teardown. A
 *    parent-pid watchdog covers the window before the child registers that
 *    listener.
 * 2. The REAPER. `stop()` / `stopAll()` / `stopAllAsync()` kill every child
 *    this provider started and delete the profile of every `task`-lifetime
 *    agent (identity.json included). serve calls the async one from its
 *    shutdown; the sync one stays as the last-resort `exit` hook.
 *
 * The child also removes its own profile on the way out when
 * `AGX_SPAWN_EPHEMERAL=1`, so even a child that outlives its reaper (the
 * spawner SIGKILLed mid-cleanup) leaves no identity behind.
 */

/** Set on a spawned serve so it watches stdin for the spawner's death. */
export const SPAWN_LIFELINE_ENV = "AGX_SPAWN_LIFELINE";
/** Set on a spawned serve whose profile must be deleted when it exits. */
export const SPAWN_EPHEMERAL_ENV = "AGX_SPAWN_EPHEMERAL";

/** How long `stop`/`stopAll` wait for a SIGTERM'd child before escalating. */
const KILL_GRACE_MS = 5_000;

/** Process-lifetime counter folded into the spawn profile's salt: two agents
 * minted for the same capability within the same millisecond must still get
 * distinct profiles (a shared directory would be two serves on one identity). */
let spawnSaltCounter = 0;

export interface LocalSpawnProviderOptions {
	/** The CLI entry to launch sub-agents with (`dist/agx.js`). */
	cliPath: string;
	/** The spawning profile: the only peer the sub-agent will serve. */
	parentProfile: string;
	parentNpub: string;
	/** Payload relays the sub-agent inherits from the parent. */
	relays: string[];
	/** Room transport for the sub-agent (so ITS serve can mirror into the room). */
	roomRelay?: string;
	/** CA for a wss:// room relay behind a private TLS terminator. */
	roomRelayCa?: string;
	/** Emission filter for the sub-agent's room reporting. */
	roomEvents?: "all" | "log" | "status";
	/** The room key TEXT (resolved by whatever precedence the parent used —
	 * flag, AGX_ROOM_KEY or profile.roomKey), delivered to the spawned agent
	 * BY ENVIRONMENT ONLY, as `AGX_ROOM_KEY` in the child's environment: it
	 * wins the resolver's precedence while the child runs and dies with the
	 * process, so a spawned profile never keeps a copy of the room's key on
	 * disk. Nothing is written into the child's profile: a task-lifetime
	 * child's directory is deleted when it stops, and even for a "long" child
	 * the key stays wherever the operator chose to keep it (env, secret
	 * store, or a `roomKey` it sets itself).
	 * Without it the child posts its lifecycle and activity lines into a
	 * sealed room UNSEALED: a spawned agent inherits the key only when it
	 * rides the environment. Like the Tailscale credentials, the key never
	 * rides a child's argv either (a `ps`-visible secret). */
	roomKey?: string;
	/** A profile on this host whose identity is a RELAY MEMBER: when set, every
	 * spawned agent mints its own bounded NIP-OA attestation from it (`agx room
	 * attest --owner <profile>`), because the parent's attestation is signed
	 * for the PARENT's key and would not verify for the child's. Without it a
	 * child on a relay that admits by membership is refused until the operator
	 * attests it by hand. */
	attestOwner?: string;
	/** Staff the new agent into the spawner's room(s) and return the room ids
	 * it should attach to. Best-effort by contract: a failed staffing (the
	 * spawner may not be a room admin) must not fail the spawn — the agent
	 * then works unattached, and only the spawner's coordination lines show. */
	attach?: (peerHex: string) => Promise<string[]>;
	/** Handler template for every spawned agent (optional). */
	handler?: string;
	/** The spawner's Tailscale config: a spawned agent on the tailnet joins
	 * with the same auth mode, hostname policy and state rules. The stored
	 * credentials are NOT copied into the spawned profile's secret store —
	 * they travel to the child's process as environment variables (which its
	 * serve resolves ahead of any stored key), so a spawned profile never
	 * keeps a copy of the parent's auth key or OAuth client secret on disk. */
	tailscale?: Profile["tailscale"];
	/** Serve readiness text; overridable for tests. */
	readyMarker?: string;
}

/**
 * Copy the spawner's Tailscale CONFIG onto the spawned profile (auth mode,
 * hostname policy, state rules) and return the environment the spawned
 * serve must run with to use the parent's credentials.
 *
 * The secret itself is deliberately NOT written to the spawned profile: a
 * throwaway agent whose directory is removed the moment its task ends would
 * otherwise keep a live copy of the parent's bearer secret until then — and
 * keep it forever if any cleanup path was ever missed. Environment variables
 * die with the process.
 *
 * Returns `{}` when the spawner does not use Tailscale.
 */
export function inheritTailscaleProfile(
	parentProfile: string,
	tailscale: Profile["tailscale"] | undefined,
	spawnedProfile: string,
): Record<string, string> {
	if (!tailscale?.enabled) {
		return {};
	}
	updateProfile(spawnedProfile, { tailscale });
	const secret = loadTailscaleSecret(parentProfile);
	const env: Record<string, string> = {};
	if (tailscale.authMode === "key" && secret.authKey) {
		env.AGX_TAILSCALE_AUTH_KEY = secret.authKey;
	}
	if (tailscale.authMode === "oauth" && secret.oauthClientSecret) {
		// The client id rides the copied config; only the secret is sensitive.
		env.AGX_TAILSCALE_OAUTH_CLIENT_SECRET = secret.oauthClientSecret;
	}
	return env;
}

/** "spawn-invoice-audit-m5x2" — safe as a directory name. */
export function spawnProfileName(capability: string, salt: string): string {
	const slug = capability.replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "task";
	return `spawn-${slug}-${salt}`;
}

interface SpawnRecord {
	child: ChildProcess;
	/** The child's stdin pipe: the spawner holds the write end for the child's
	 * whole life and never writes. Kept referenced so it cannot be garbage
	 * collected (a GC'd pipe would close stdin and kill the lifeline). */
	stdin: NodeJS.WritableStream | null;
	profile: string;
	lifetime: "task" | "long";
	stopped: boolean;
}

/** SIGTERM the child, wait for it to exit, SIGKILL if it ignores the grace. */
async function killAndWait(child: ChildProcess, graceMs = KILL_GRACE_MS): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) {
		return;
	}
	child.kill("SIGTERM");
	await new Promise<void>((resolve) => {
		if (child.exitCode !== null || child.signalCode !== null) {
			resolve();
			return;
		}
		child.once("close", () => resolve());
		const timer = setTimeout(resolve, graceMs);
		timer.unref?.();
	});
	if (child.exitCode === null && child.signalCode === null) {
		child.kill("SIGKILL");
	}
}

/** Delete a task-lifetime agent's profile — its private key and journal with
 * it. `force` so an already-removed directory (the child cleans up after
 * itself) is not an error. */
function removeSpawnedProfile(name: string): void {
	rmSync(profileDir(name), { recursive: true, force: true });
}

export class LocalSpawnProvider implements SpawnProvider {
	private readonly spawns: SpawnRecord[] = [];

	constructor(private readonly options: LocalSpawnProviderOptions) {}

	async start(spec: { capability: string; lifetime?: "task" | "long" }): Promise<SpawnedAgent> {
		const lifetime = spec.lifetime ?? "task";
		const name = spawnProfileName(
			spec.capability,
			`${Date.now().toString(36)}-${(++spawnSaltCounter).toString(36)}${Math.random().toString(36).slice(2, 6)}`,
		);
		const cli = this.options.cliPath;
		const agx = (args: string[]): void => {
			const result = spawnSync(process.execPath, [cli, "--profile", name, ...args], {
				encoding: "utf8",
				timeout: 60_000,
			});
			if (result.status !== 0) {
				throw new Error(
					`agx ${args.join(" ")} failed for the spawned profile: ${result.stderr ?? result.stdout ?? "no output"}`,
				);
			}
		};

		// Everything from the first `identity new` to the readiness check can
		// fail (a relay CLI step, a refused staffing, a child that never became
		// ready). On any of those paths this block leaves NOTHING behind: the
		// half-initialized profile — which may already hold a private key, and
		// under `inheritTailscaleProfile` no secret since that one travels by
		// environment — is deleted and the half-started child is killed.
		let child: ChildProcess | undefined;
		try {
			agx(["identity", "new"]);
			for (const relay of this.options.relays) {
				agx(["config", "set", "relays", relay]);
			}
			// A human-readable name for the room's people panel and the agent's
			// own line prefix (serve publishes it as a kind-0 profile).
			agx(["config", "set", "org", `Sub-agent (${spec.capability})`]);
			const spawnEnv = inheritTailscaleProfile(this.options.parentProfile, this.options.tailscale, name);
			// The sub-agent serves exactly one peer: the profile that spawned it.
			agx(["identity", "allow", this.options.parentNpub]);
			// Room transport + filter, so its own serve mirrors live.
			if (this.options.roomRelay) {
				agx(["config", "set", "roomRelay", this.options.roomRelay]);
				if (this.options.roomRelayCa) {
					agx(["config", "set", "roomRelayCa", this.options.roomRelayCa]);
				}
				if (this.options.roomEvents) {
					agx(["config", "set", "roomEvents", this.options.roomEvents]);
				}
			// The room key travels BY ENVIRONMENT ONLY (same discipline as the
			// Tailscale credentials above): the child's serve resolves it
			// ahead of any stored key, and no copy of the room's key is ever
			// written to the child's profile — a task-lifetime child's
			// directory is deleted when it stops, and nothing the operator
			// only handed over by flag or env lingers in the shared
			// $AGX_HOME/config.json.
				// Admission on a relay that gates writes by membership: mint THIS
				// child its own attestation from an owner profile on this host
				// (the parent's is signed for the parent's key and would not
				// verify for the child's). Bounded like every attestation.
				if (this.options.attestOwner) {
					agx([
						"room", "attest",
						"--owner", this.options.attestOwner,
						"--conditions", `created_at<${Math.floor(Date.now() / 1000) + 24 * 3600}`,
					]);
				}
			}

			const identity = loadIdentityFile(name, { allowInsecurePerms: true });
			// Staffed into the spawner's room(s) BEFORE its serve starts, so its
			// first task's statuses post instead of being refused. Failure is the
			// spawner not being an admin: the agent works, just unattached.
			const roomIds = this.options.attach ? await this.options.attach(identity.publicKey) : [];
			child = spawn(
				process.execPath,
				[
					cli,
					"--profile", name,
					"serve",
					...(roomIds.length > 0 ? ["--room", roomIds[0]] : []),
					...(this.options.handler
						? ["--handler", this.options.handler]
						: ["--capability", spec.capability]),
				],
				{
					stdio: ["pipe", "pipe", "pipe"],
					// The LIFELINE: the spawner holds the child's stdin write end open
					// and never writes to it, so the pipe closes the moment this
					// process dies — by exit, signal, or kill -9 — and the child's
					// serve (flagged below) tears itself down on the EOF.
					env: {
						...process.env,
						[SPAWN_LIFELINE_ENV]: "1",
						...(lifetime === "task" ? { [SPAWN_EPHEMERAL_ENV]: "1" } : {}),
						...spawnEnv,
						// The room key BY ENVIRONMENT (same discipline as the
						// Tailscale credentials above): the child's serve resolves
						// it ahead of any stored key, and a deleted profile can
						// never keep a copy of the room's key on disk.
						...(this.options.roomKey ? { AGX_ROOM_KEY: this.options.roomKey } : {}),
					},
				},
			);
			// Never written to and never ended: when this process exits the OS
			// closes the pipe for us. The error handler only keeps a dead child's
			// EPIPE from surfacing as an uncaught exception.
			child.stdin?.on("error", () => {});

			// The spawned agent's output is echoed through THIS process, prefixed —
			// the operator (and a demo that streams this process's stdout) sees the
			// sub-agent work in real time, not only at teardown.
			let output = "";
			let rest = "";
			const echo = (d: Buffer): void => {
				output += d.toString();
				rest += d.toString();
				const lines = rest.split("\n");
				rest = lines.pop() ?? "";
				for (const line of lines) {
					if (line.trim()) {
						console.log(`[spawn:${spec.capability}] ${line}`);
					}
				}
			};
			child.stdout?.on("data", echo);
			child.stderr?.on("data", echo);
			child.on("close", (code) => {
				if (rest.trim()) {
					console.log(`[spawn:${spec.capability}] ${rest}`);
				}
				if (code !== null && code !== 0) {
					console.error(`[spawn:${spec.capability}] exited with ${code}:\n${output.slice(-2000)}`);
				}
			});
			const readyMarker = this.options.readyMarker ?? "watching for messages";
			const deadline = Date.now() + 30_000;
			while (!output.includes(readyMarker)) {
				if (child.exitCode !== null || child.signalCode !== null) {
					throw new Error(
						`the spawned agent for "${spec.capability}" exited before it was ready (code ${child.exitCode}, signal ${child.signalCode}):\n${output.slice(-2000)}`,
					);
				}
				if (Date.now() > deadline) {
					throw new Error(`the spawned agent for "${spec.capability}" never became ready:\n${output.slice(-2000)}`);
				}
				await new Promise((resolve) => setTimeout(resolve, 200));
			}

			const record: SpawnRecord = {
				child,
				stdin: child.stdin,
				profile: name,
				lifetime,
				stopped: false,
			};
			this.spawns.push(record);
			return {
				npub: identity.npub,
				stop: async (): Promise<void> => {
					if (record.stopped) {
						return;
					}
					record.stopped = true;
					await killAndWait(record.child);
					// An ephemeral ("task") agent leaves nothing behind: its key and
					// journal are removed with the process. A "long" agent stays.
					if (record.lifetime === "task") {
						removeSpawnedProfile(name);
					}
				},
			};
		} catch (error) {
			// Failure of spawn setup or the readiness check: the child may be
			// running (killed below) and its profile definitely exists. Neither
			// may outlive this throw — a half-minted identity.json on disk is a
			// private key nobody owns.
			if (child) {
				await killAndWait(child).catch(() => child!.kill("SIGKILL"));
			}
			removeSpawnedProfile(name);
			throw error;
		}
	}

	/** Graceful reaping for serve shutdown: anything still running dies and
	 * every `task`-lifetime agent's profile is deleted. Awaited by serve's
	 * shutdown (bounded by the kill grace, so Ctrl-C always returns). */
	async stopAllAsync(): Promise<void> {
		const pending = this.spawns.filter((record) => !record.stopped);
		for (const record of pending) {
			record.stopped = true;
			if (record.child.exitCode === null && record.child.signalCode === null) {
				record.child.kill("SIGTERM");
			}
		}
		// All children die in parallel; the whole reap is bounded by one grace.
		await Promise.all(pending.map(async (record) => {
			await new Promise<void>((resolve) => {
				if (record.child.exitCode !== null || record.child.signalCode !== null) {
					resolve();
					return;
				}
				record.child.once("close", () => resolve());
				const timer = setTimeout(resolve, KILL_GRACE_MS);
				timer.unref?.();
			});
			if (record.child.exitCode === null && record.child.signalCode === null) {
				record.child.kill("SIGKILL");
			}
			if (record.lifetime === "task") {
				removeSpawnedProfile(record.profile);
			}
		}));
	}

	/** Best-effort reaping for the `exit` event, which cannot await: anything
	 * still running is SIGTERM'd (the lifeline closes with this process, so
	 * the child dies regardless) and the ephemeral profiles are deleted. A
	 * child that briefly writes after the delete fails its writes and deletes
	 * the directory again on its own way out. */
	stopAll(): void {
		for (const record of this.spawns) {
			if (record.stopped) {
				continue;
			}
			record.stopped = true;
			if (record.child.exitCode === null && record.child.signalCode === null) {
				record.child.kill("SIGTERM");
			}
			if (record.lifetime === "task") {
				removeSpawnedProfile(record.profile);
			}
		}
	}
}
