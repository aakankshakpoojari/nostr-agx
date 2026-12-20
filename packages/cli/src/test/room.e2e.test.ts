import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Event } from "nostr-tools";
import { roomSealAad, aesRoomCipher, decodeRoomKey, encodeRoomKey, generateRoomKey, ROOM_SEAL_PREFIX } from "@nostr-agx/buzz";
import { startMockBuzzRelay, type MockBuzzRelay } from "./mock-buzz-relay.js";

/** The v2 seal's AAD, rebuilt from a stored kind:9 event — what a member
 * holding the key must present to open the body. */
function openStored(cipher: ReturnType<typeof aesRoomCipher>, event: Event): string {
	const tag = (name: string): string | null => event.tags.find((t) => t[0] === name)?.[1] ?? null;
	return cipher.decrypt(
		event.content,
		roomSealAad({ h: tag("h") ?? "", kind: event.kind, pubkey: event.pubkey, to: tag("to"), status: tag("status") }),
	);
}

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

	it("client-side encryption: the relay holds sealed bodies it cannot read", async () => {
		const owner = "e2e-enc-owner";
		await newAgentProfile(owner);
		const profileKey = randomBytes(32).toString("hex");

		// `room keygen` prints a key in the shape every member sets out-of-band.
		const generated = await agx("--profile", owner, "--json", "room", "keygen");
		expect(generated.code, generated.stderr).toBe(0);
		const generatedKey = (JSON.parse(generated.stdout) as { roomKey: string }).roomKey;
		expect(generatedKey).toMatch(/^[0-9a-f]{64}$/);

		// The profile path (config set) and the flag path (--room-key) both arm
		// the seal — a member's harness would use the env var, same resolver.
		expect((await agx("--profile", owner, "config", "set", "roomKey", profileKey)).code).toBe(0);
		const created = await agx("--profile", owner, "--json", "room", "create", "t-enc", "--topic", "enc");
		expect(created.code, created.stderr).toBe(0);
		const { roomId } = JSON.parse(created.stdout) as { roomId: string };

		const posted = await agx(
			"--profile",
			owner,
			"room",
			"post",
			roomId,
			"sealed: the auditor approved invoice 42",
			"--status",
			"working",
		);
		expect(posted.code, posted.stderr).toBe(0);
		const flagged = await agx(
			"--profile",
			owner,
			"room",
			"post",
			roomId,
			"sealed under the flag's key instead",
			"--room-key",
			generatedKey,
		);
		expect(flagged.code, flagged.stderr).toBe(0);

		// What the relay holds for this room: ciphertext both times — the
		// plaintext appears NOWHERE in what the operator can read — while the
		// routing tags it needs stay intact.
		const sealed = relay
			.storedEvents()
			.filter((e) => e.kind === 9 && e.tags.some((t) => t[0] === "h" && t[1] === roomId));
		expect(sealed).toHaveLength(2);
		for (const event of sealed) {
			expect(event.content.startsWith(ROOM_SEAL_PREFIX)).toBe(true);
			expect(event.content).not.toContain("auditor approved");
			expect(event.content).not.toContain("flag's key");
		}
		expect(sealed[0]?.tags).toContainEqual(["h", roomId]);
		expect(sealed[0]?.tags).toContainEqual(["status", "working"]);

		// WHICH key sealed each body — the flag's value must win, not fall back
		// to the profile's. Each body opens ONLY under the key that sealed it
		// (the seal binds the event envelope as AAD), so this catches a dropped
		// flag even though both bodies carry the same ciphertext prefix.
		const first = openStored(aesRoomCipher(decodeRoomKey(profileKey)), sealed[0]!);
		expect(first).toBe("sealed: the auditor approved invoice 42");
		const flaggedBody = openStored(aesRoomCipher(decodeRoomKey(generatedKey)), sealed[1]!);
		expect(flaggedBody).toBe("sealed under the flag's key instead");
		// …and the profile's key does NOT open the flagged body.
		expect(() => openStored(aesRoomCipher(decodeRoomKey(profileKey)), sealed[1]!)).toThrow();
	}, 30_000);

	it("room post --room-key seals with the TYPED key even with no env and no profile key", async () => {
		// The pure flag path: `start()` strips every AGX_* variable, and this
		// profile has no roomKey config — the typed key is the ONLY key in play.
		// A dropped flag would post plaintext, silently.
		const owner = "e2e-flag-only";
		await newAgentProfile(owner);
		const key = encodeRoomKey(generateRoomKey());

		const created = await agx("--profile", owner, "--json", "room", "create", "t-flag", "--topic", "flag");
		expect(created.code, created.stderr).toBe(0);
		const { roomId } = JSON.parse(created.stdout) as { roomId: string };

		const posted = await agx("--profile", owner, "room", "post", roomId, "typed key only", "--room-key", key);
		expect(posted.code, posted.stderr).toBe(0);

		const stored = relay
			.storedEvents()
			.filter((e) => e.kind === 9 && e.tags.some((t) => t[0] === "h" && t[1] === roomId));
		expect(stored).toHaveLength(1);
		const body = stored[0]!.content;
		// Sealed at all …
		expect(body.startsWith(ROOM_SEAL_PREFIX)).toBe(true);
		expect(body).not.toContain("typed key only");
		// …and under the TYPED key specifically.
		expect(openStored(aesRoomCipher(decodeRoomKey(key)), stored[0]!)).toBe("typed key only");
	}, 30_000);

	it("room attest: the owner's attestation rides the NIP-42 AUTH event", async () => {
		const owner = "e2e-oa-owner";
		const agent = "e2e-oa-agent";
		await newAgentProfile(owner);
		await newAgentProfile(agent);

		const minted = await agx("--profile", agent, "--json", "room", "attest", "--owner", owner);
		expect(minted.code, minted.stderr).toBe(0);
		const att = JSON.parse(minted.stdout) as { owner: string; conditions: string; attestation: string };
		// The default grant is TIME-BOUNDED (24h): a `kind=`-only attestation
		// would be open-ended relay access through the owner (Buzz ignores
		// `kind=` at admission).
		expect(att.conditions).toMatch(/^kind=9&created_at<\d+$/);
		expect(Number(att.conditions.match(/created_at<(\d+)/)![1]) * 1000).toBeGreaterThan(Date.now());
		expect(att.attestation).toMatch(/^[0-9a-f]{128}$/);
		expect(att.owner).toMatch(/^[0-9a-f]{64}$/);
		// self-attestation is refused
		const selfMint = await agx("--profile", owner, "room", "attest", "--owner", owner);
		expect(selfMint.code).not.toBe(0);
		expect(selfMint.stderr).toMatch(/same key/);

		// The agent connects, creates a room and posts — the relay holds the
		// AUTH event with the owner's `auth` tag, while the posts stay authored
		// by the AGENT key (NIP-OA is provenance, not an identity override).
		const created = await agx("--profile", agent, "--json", "room", "create", "t-oa", "--topic", "oa");
		expect(created.code, created.stderr).toBe(0);
		const { roomId } = JSON.parse(created.stdout) as { roomId: string };
		const posted = await agx("--profile", agent, "room", "post", roomId, "owned agent reporting in");
		expect(posted.code, posted.stderr).toBe(0);

		const authEvent = relay.authEvents().at(-1)!;
		const authTag = authEvent.tags.find((t) => t[0] === "auth");
		expect(authTag).toBeDefined();
		expect(authTag![1]).toBe(att.owner);
		expect(authTag![2]).toBe(att.conditions);
		expect(authTag![3]).toBe(att.attestation);

		// A `kind=9` grant WITHOUT a `created_at<` clause has no expiry at all —
		// the human line must say so, not print an epoch-zero date. Re-minted
		// AFTER the connect above, so the AUTH event still carries the default.
		const unbounded = await agx("--profile", agent, "room", "attest", "--owner", owner, "--conditions", "kind=9");
		expect(unbounded.code, unbounded.stderr).toBe(0);
		expect(unbounded.stdout).toContain("no created_at< bound");
		expect(unbounded.stdout).not.toContain("1970-01-01");

		const post = relay
			.storedEvents()
			.filter((e) => e.kind === 9 && e.tags.some((t) => t[0] === "h" && t[1] === roomId))
			.at(-1)!;
		expect(post.pubkey).not.toBe(att.owner);
	}, 30_000);
	it("two rooms, two keys: the keyring picks by room id", async () => {
		const owner = "e2e-ring-owner";
		await newAgentProfile(owner);
		const keyA = encodeRoomKey(generateRoomKey());
		const keyB = encodeRoomKey(generateRoomKey());

		const createdA = await agx("--profile", owner, "--json", "room", "create", "t-ring-a", "--topic", "acme");
		const createdB = await agx("--profile", owner, "--json", "room", "create", "t-ring-b", "--topic", "otherco");
		expect(createdA.code, createdA.stderr).toBe(0);
		expect(createdB.code, createdB.stderr).toBe(0);
		const roomA = (JSON.parse(createdA.stdout) as { roomId: string }).roomId;
		const roomB = (JSON.parse(createdB.stdout) as { roomId: string }).roomId;

		// The per-room keyring (what `room receive` / `room rotate` write): two
		// meetings, two keys, one profile. A shared deployment key would hand
		// otherco every acme room — the point of the per-room keyring.
		const set = await agx(
			"--profile",
			owner,
			"config",
			"set",
			"roomKeys",
			JSON.stringify({ [roomA]: keyA, [roomB]: keyB }),
		);
		expect(set.code, set.stderr).toBe(0);

		const postedA = await agx("--profile", owner, "room", "post", roomA, "acme discusses acme things", "--status", "working");
		const postedB = await agx("--profile", owner, "room", "post", roomB, "otherco discusses otherco things", "--status", "working");
		expect(postedA.code, postedA.stderr).toBe(0);
		expect(postedB.code, postedB.stderr).toBe(0);

		// The relay holds ciphertext for both rooms — and each room's body
		// opens ONLY under that room's key.
		const storedA = relay.storedEvents().filter((e) => e.kind === 9 && e.tags.some((t) => t[0] === "h" && t[1] === roomA));
		const storedB = relay.storedEvents().filter((e) => e.kind === 9 && e.tags.some((t) => t[0] === "h" && t[1] === roomB));
		expect(storedA).toHaveLength(1);
		expect(storedB).toHaveLength(1);
		expect(openStored(aesRoomCipher(decodeRoomKey(keyA)), storedA[0]!)).toBe("acme discusses acme things");
		expect(openStored(aesRoomCipher(decodeRoomKey(keyB)), storedB[0]!)).toBe("otherco discusses otherco things");
		// The cross key opens neither: acme's body is unreadable to otherco.
		expect(() => openStored(aesRoomCipher(decodeRoomKey(keyB)), storedA[0]!)).toThrow();
		expect(() => openStored(aesRoomCipher(decodeRoomKey(keyA)), storedB[0]!)).toThrow();

		// `room keys` lists both rooms and prints no key material.
		const listed = await agx("--profile", owner, "--json", "room", "keys");
		expect(listed.code, listed.stderr).toBe(0);
		const ring = JSON.parse(listed.stdout) as { rooms: { roomId: string; sealed: boolean }[] };
		expect(ring.rooms.map((r) => r.roomId).sort()).toEqual([roomA, roomB].sort());
		expect(listed.stdout).not.toContain(keyA);
		expect(listed.stdout).not.toContain(keyB);

		// `room forget` drops one meeting's key without touching the other.
		const forgotten = await agx("--profile", owner, "--json", "room", "forget", roomA);
		expect(forgotten.code, forgotten.stderr).toBe(0);
		const after = await agx("--profile", owner, "--json", "room", "keys");
		const afterRing = JSON.parse(after.stdout) as { rooms: { roomId: string }[] };
		expect(afterRing.rooms.map((r) => r.roomId)).toEqual([roomB]);
		// …and a post to the forgotten room now runs UNSEALED (its body is
		// plaintext on the relay — visible, and safe to sweep for).
		const plainPost = await agx("--profile", owner, "room", "post", roomA, "key forgotten, unsealed again");
		expect(plainPost.code, plainPost.stderr).toBe(0);
		const plain = relay
			.storedEvents()
			.filter((e) => e.kind === 9 && e.tags.some((t) => t[0] === "h" && t[1] === roomA))
			.at(-1)!;
		expect(plain.content.startsWith(ROOM_SEAL_PREFIX)).toBe(false);
	}, 30_000);
});

