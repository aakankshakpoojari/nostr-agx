import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockBuzzRelay, type MockBuzzRelay } from "./mock-buzz-relay.js";

/**
 * The BUILT CLI (`dist/agx.js`) against a mock Buzz relay: the room lifecycle
 * create → staff → post → archive end to end, plus the invariant that gives the
 * room layer its shape — a task envelope never enters a room message.
 *
 *   pnpm build && pnpm --filter @nostr-agx/cli vitest run src/test/room.e2e.test.ts
 *
 * Not part of `test:unit`: it needs a fresh build.
 */

const AGX = fileURLToPath(new URL("../../dist/agx.js", import.meta.url));

interface Run {
	code: number | null;
	stdout: string;
	stderr: string;
}

let home: string;
let relay: MockBuzzRelay;

function start(...args: string[]): Promise<Run> {
	const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: "1" };
	for (const key of Object.keys(env)) {
		if (key.startsWith("AGX_")) {
			delete env[key];
		}
	}
	env.AGX_HOME = home;
	const proc = spawn(process.execPath, [AGX, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
	let stdout = "";
	let stderr = "";
	return new Promise((resolve, reject) => {
		proc.stdout?.on("data", (d: Buffer) => {
			stdout += d.toString();
		});
		proc.stderr?.on("data", (d: Buffer) => {
			stderr += d.toString();
		});
		proc.on("error", reject);
		proc.on("close", (code) => resolve({ code, stdout, stderr }));
	});
}

async function until(condition: () => boolean, timeoutMs: number): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() > deadline) {
			throw new Error("condition not met in time");
		}
		await new Promise((r) => setTimeout(r, 25));
	}
}

async function agx(...args: string[]): Promise<Run> {
	return start(...args);
}

/** A fresh profile pointed at the mock Buzz relay; returns its npub. */
async function newAgentProfile(name: string): Promise<string> {
	await agx("--profile", name, "identity", "new");
	await agx("--profile", name, "config", "set", "relays", "ws://127.0.0.1:9");
	await agx("--profile", name, "config", "set", "roomRelay", relay.url);
	const show = await agx("--profile", name, "identity", "show");
	const npub = /npub1[0-9a-z]+/.exec(show.stdout)?.[0];
	if (!npub) {
		throw new Error(`no npub in \`identity show\` output:\n${show.stdout}`);
	}
	return npub;
}

describe.skipIf(!existsSync(AGX))("room lifecycle e2e", () => {
	beforeAll(async () => {
		home = mkdtempSync(join(tmpdir(), "agx-e2e-room-"));
		relay = await startMockBuzzRelay();
	});

	afterAll(async () => {
		await relay?.close();
		rmSync(home, { recursive: true, force: true });
	});

	it("create → staff → post → archive, with the payload rule intact", async () => {
		const worker = await newAgentProfile("e2e-worker");
		const owner = await newAgentProfile("e2e-owner");

		// ── create: kind 9007 ────────────────────────────────────────────────
		const created = await agx("--profile", "e2e-owner", "--json", "room", "create", "demo-task-1", "--topic", "demo", "--participant", worker);
		expect(created.code, created.stderr).toBe(0);
		const createJson = JSON.parse(created.stdout) as { roomId: string; name: string };
		expect(createJson.name).toBe("task:demo-task-1:demo");
		expect(createJson.roomId).toMatch(/^[0-9a-f-]{36}$/);
		const createEvent = relay.storedEvents().find((e) => e.kind === 9007);
		expect(createEvent).toBeDefined();
		expect(createEvent?.tags).toContainEqual(["h", createJson.roomId]);
		expect(createEvent?.tags).toContainEqual(["name", "task:demo-task-1:demo"]);
		expect(createEvent?.tags).toContainEqual(["channel_type", "workflow"]);
		expect(createEvent?.tags).toContainEqual(["visibility", "private"]);
		// The worker rode the create as a p tag.
		expect(createEvent?.tags.some((t) => t[0] === "p")).toBe(true);

		// The room is discoverable in the profile's own mapping.
		const listed = await agx("--profile", "e2e-owner", "--json", "room", "list");
		expect(listed.code, listed.stderr).toBe(0);
		expect(listed.stdout).toContain("task:demo-task-1:demo");

		// ── staff: kind 9000, with the relay's members report ────────────────
		const observer = await newAgentProfile("e2e-observer");
		const staffed = await agx("--profile", "e2e-owner", "--json", "room", "staff", createJson.roomId, observer);
		expect(staffed.code, staffed.stderr).toBe(0);
		const staffJson = JSON.parse(staffed.stdout) as { ok: boolean; report: { added: string[] } };
		expect(staffJson.ok).toBe(true);
		expect(staffJson.report.added).toHaveLength(1);
		const staffEvent = relay.storedEvents().find((e) => e.kind === 9000);
		expect(staffEvent?.tags).toContainEqual(["h", createJson.roomId]);

		// ── post: kind 9 coordination lines ──────────────────────────────────
		const posted = await agx(
			"--profile",
			"e2e-owner",
			"room",
			"post",
			createJson.roomId,
			"handed to the worker — task sent over the 1:1 transport",
			"--status",
			"handed-off",
		);
		expect(posted.code, posted.stderr).toBe(0);
		expect(posted.stdout).toContain("handed to the worker");

		// ── a task envelope never enters the room ────────────────────────────
		const envelope = JSON.stringify({ t: "req", taskId: "demo-task-1", capability: "invoice.review", payload: { amount: 4200 } });
		const refused = await agx("--profile", "e2e-owner", "room", "post", createJson.roomId, envelope);
		expect(refused.code).not.toBe(0);
		expect(refused.stderr).toContain("task envelope");

		// ── archive: kind 9002, archived=true ────────────────────────────────
		const closed = await agx("--profile", "e2e-owner", "--json", "room", "close", createJson.roomId);
		expect(closed.code, closed.stderr).toBe(0);
		const archiveEvent = relay.storedEvents().find((e) => e.kind === 9002);
		expect(archiveEvent?.tags).toContainEqual(["h", createJson.roomId]);
		expect(archiveEvent?.tags).toContainEqual(["archived", "true"]);

		// The final list reflects the archive; a post to an archived room fails.
		const finalList = await agx("--profile", "e2e-owner", "--json", "room", "list");
		expect(finalList.stdout).toContain('"roomState": "archived"');
		const afterArchive = await agx("--profile", "e2e-owner", "room", "post", createJson.roomId, "anyone there?");
		expect(afterArchive.code).not.toBe(0);
		expect(afterArchive.stderr).toContain("archived");

		// ── what the relay holds tells the whole story ───────────────────────
		const stored = relay.storedEvents();
		expect(stored.map((e) => e.kind)).toEqual([9007, 9000, 9, 9002]);
		// NIP-42 happened: the owner answered the challenge with kind 22242.
		expect(relay.authEvents()[0]?.kind).toBe(22242);
		// Every room message is coordination prose — none is valid JSON with a
		// task envelope's `t` discriminator.
		for (const event of stored.filter((e) => e.kind === 9)) {
			let parsed: unknown = null;
			try {
				parsed = JSON.parse(event.content);
			} catch {
				continue; // prose — exactly what a room message should be
			}
			expect((parsed as { t?: string }).t).toBeUndefined();
		}
		// The status line carries its tags — and deliberately no `task` tag:
		// the app's thread drops task-tagged kind-9s.
		const status = stored.find((e) => e.kind === 9);
		expect(status?.tags).toContainEqual(["status", "handed-off"]);
		expect(status?.tags.some((t) => t[0] === "task")).toBe(false);

		// The one-shot staff command wrote the observer into the profile's mapping.
		const mapping = await agx("--profile", "e2e-owner", "--json", "room", "list");
		const rooms = JSON.parse(mapping.stdout) as { rooms: { participants: string[] }[] };
		expect(rooms.rooms[0]?.participants).toHaveLength(2);
	}, 30_000);

	it("reports the relay's rejected participants", async () => {
		const owner = "e2e-reject-owner";
		await newAgentProfile(owner);
		const stranger = await newAgentProfile("e2e-reject-stranger");
		const created = await agx("--profile", owner, "--json", "room", "create", "t-reject", "--topic", "x");
		const { roomId } = JSON.parse(created.stdout) as { roomId: string };

		// Ask the mock to refuse this participant in the members report.
		const { normalizePubkey } = await import("@nostr-agx/nostr");
		const strangerHex = normalizePubkey(stranger);
		expect(strangerHex).not.toBeNull();
		relay.refuseInStaffReport(strangerHex as string);

		const staffed = await agx("--profile", owner, "--json", "room", "staff", roomId, stranger);
		// The relay accepted the event and reported the person as rejected.
		expect(staffed.code, staffed.stderr).toBe(0);
		const report = JSON.parse(staffed.stdout) as { report: { rejected: { reason: string; pubkeys: string[] }[]; added: string[] } };
		expect(report.report.added).toHaveLength(0);
		expect(report.report.rejected[0]?.pubkeys[0]).toBe(strangerHex);
		expect(report.report.rejected[0]?.reason).toContain("restricted");
	}, 30_000);

	it("connects with NIP-42 before publishing (auth-required refused first)", async () => {
		// The mock refuses unauthenticated EVENTs; every command above already
		// succeeded, which is only possible if the client answered the challenge
		// before its first EVENT. One AUTH per room command (create, staff, post,
		// close, and the second test's create + staff).
		await until(() => relay.authEvents().length >= 6, 10_000);
		for (const auth of relay.authEvents()) {
			expect(auth.kind).toBe(22242);
		}
	}, 15_000);
});
