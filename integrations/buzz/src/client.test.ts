import { localSigner } from "@nostr-agx/nostr";
import { finalizeEvent, getPublicKey, type Event, type EventTemplate } from "nostr-tools";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AUTH_KIND, AUTH_GRACE_MS, BuzzClient } from "./client.js";
import { mintOwnerAttestation } from "./owner-attestation.js";

/** A distinct owner key for the NIP-OA tests (the agent's SECRET is …9s). */
const OWNER_SECRET_HEX = "11".repeat(32);

/**
 * The client talks to an untrusted relay over raw frames, so the tests drive a
 * fake WebSocket (the pattern of packages/nostr/src/relay-pool.test.ts, one
 * level lower: frames instead of nostr-tools' Relay). Every frame the client
 * sends is recorded; the test pushes relay frames back in.
 *
 * `vi.mock` is hoisted above this file's declarations, so the fake and the
 * instance list it registers itself into live in `vi.hoisted`.
 */

const SECRET = new Uint8Array(32).fill(9);
const signer = localSigner(SECRET);

const { FakeSocket, sockets } = vi.hoisted(() => {
	class FakeSocket {
		url: string;
		sent: unknown[][] = [];
		onopen: (() => void) | null = null;
		onmessage: ((event: { data: string }) => void) | null = null;
		onclose: (() => void) | null = null;
		onerror: ((event?: unknown) => void) | null = null;
		closedByTest = false;

		constructor(url: string) {
			this.url = url;
			sockets.push(this);
		}

		send(data: string): void {
			this.sent.push(JSON.parse(data) as unknown[]);
		}

		close(): void {
			this.closedByTest = true;
			queueMicrotask(() => this.onclose?.());
		}

		// ---- test seams -----------------------------------------------------

		/** Simulate the server side: socket open, then frames. */
		openAnd(...frames: unknown[][]): void {
			this.onopen?.();
			for (const frame of frames) {
				this.receive(frame);
			}
		}

		receive(frame: unknown[]): void {
			this.onmessage?.({ data: JSON.stringify(frame) });
		}

		frame(i: number): unknown[] {
			const frame = this.sent[i];
			if (!frame) {
				throw new Error(`no frame ${i}; sent ${this.sent.length}`);
			}
			return frame;
		}

		get lastFrame(): unknown[] {
			return this.frame(this.sent.length - 1);
		}
	}
	const sockets: InstanceType<typeof FakeSocket>[] = [];
	return { FakeSocket, sockets };
});

vi.mock("ws", () => ({ default: FakeSocket }));

/** The kind:22242 template the client should have sent, from a captured frame. */
function authFrame(): { challenge: string; relay: string; kind: number } | null {
	const frame = sockets[0]?.sent.find((f) => f[0] === "AUTH") as [string, Event] | undefined;
	if (!frame) {
		return null;
	}
	const event = frame[1];
	const tag = (name: string) => event.tags.find((t) => t[0] === name)?.[1];
	return { challenge: tag("challenge") ?? "", relay: tag("relay") ?? "", kind: event.kind };
}

function authEvent(): Event | undefined {
	const frame = sockets[0]?.sent.find((f) => f[0] === "AUTH") as [string, Event] | undefined;
	return frame?.[1];
}

beforeEach(() => {
	sockets.length = 0;
});

afterEach(() => {
	vi.useRealTimers();
});

describe("BuzzClient NIP-42", () => {
	it("answers the relay's challenge before connect() resolves", async () => {
		const client = new BuzzClient({ url: "ws://buzz.test:3000", signer });
		const done = client.connect();
		// Challenge arrives on open, like Buzz sends it.
		sockets[0]!.openAnd(["AUTH", "c-1"]);
		await done;

		const auth = authFrame();
		expect(auth).not.toBeNull();
		expect(auth!.kind).toBe(AUTH_KIND);
		expect(auth!.challenge).toBe("c-1");
		expect(auth!.relay).toBe("ws://buzz.test:3000");
		expect(client.isAuthenticated).toBe(true);
	});

	it("resolves after the grace period when the relay never challenges", async () => {
		vi.useFakeTimers();
		const client = new BuzzClient({ url: "ws://buzz.test", signer });
		const done = client.connect();
		sockets[0]!.onopen?.();
		vi.advanceTimersByTime(AUTH_GRACE_MS + 1);
		await done;
		expect(client.isOpen).toBe(true);
	}, 10_000);

	it("rejects connect when the socket errors", async () => {
		const client = new BuzzClient({ url: "ws://buzz.test", signer });
		const done = client.connect();
		sockets[0]!.onopen?.();
		sockets[0]!.onerror?.(new Error("econnrefused"));
		await expect(done).rejects.toThrow(/could not connect/);
	});
});

describe("BuzzClient publish", () => {
	async function connectedClient(): Promise<BuzzClient> {
		const client = new BuzzClient({ url: "ws://buzz.test", signer });
		const done = client.connect();
		sockets[0]!.openAnd(["AUTH", "c"]);
		await done;
		return client;
	}

	it("sends the signed EVENT and resolves with the relay's OK message and tags", async () => {
		const client = await connectedClient();
		const template: EventTemplate = { kind: 9, created_at: 100, tags: [["h", "room"]], content: "hi" };
		const done = client.publish(template);
		// Signing is async; let the EVENT hit the wire.
		await new Promise((resolve) => setTimeout(resolve, 0));

		const frame = sockets[0]!.lastFrame;
		expect(frame[0]).toBe("EVENT");
		const event = frame[1] as Event;
		expect(event.kind).toBe(9);
		expect(event.pubkey).toBe(getPublicKey(SECRET));

		sockets[0]!.receive(["OK", event.id, true, "members: {\"added\":[\"aa\"]}", ["mark", "x"]]);
		const ok = await done;
		expect(ok.ok).toBe(true);
		expect(ok.message).toContain("members:");
		expect(ok.tags).toEqual([["mark", "x"]]);
	});

	it("resolves with ok:false (does not throw) when the relay refuses", async () => {
		const client = await connectedClient();
		const done = client.publish({ kind: 9, created_at: 100, tags: [["h", "room"]], content: "hi" });
		await new Promise((resolve) => setTimeout(resolve, 0));
		const event = sockets[0]!.lastFrame[1] as Event;
		sockets[0]!.receive(["OK", event.id, false, "restricted: not a member"]);
		const ok = await done;
		expect(ok.ok).toBe(false);
		expect(ok.message).toContain("restricted");
	});

	it("rejects when the relay closes the socket with the publish pending", async () => {
		const client = await connectedClient();
		const done = client.publish({ kind: 9, created_at: 100, tags: [["h", "room"]], content: "hi" });
		await new Promise((resolve) => setTimeout(resolve, 0));
		sockets[0]!.onclose?.();
		await expect(done).rejects.toThrow(/closed with the publish pending/);
	});
});

describe("BuzzClient subscribe", () => {
	async function connectedClient(): Promise<{ client: BuzzClient; socket: InstanceType<typeof FakeSocket> }> {
		const client = new BuzzClient({ url: "ws://buzz.test", signer });
		const done = client.connect();
		sockets[0]!.openAnd(["AUTH", "c"]);
		await done;
		return { client, socket: sockets[0]! };
	}

	it("sends a REQ with the filter, delivers events and EOSE, and CLOSEs on unsubscribe", async () => {
		const { client, socket } = await connectedClient();
		const events: Event[] = [];
		let eose = false;
		const sub = client.subscribe({ kinds: [9], "#h": ["room-1"] }, {
			onevent: (event) => {
				events.push(event);
			},
			oneose: () => {
				eose = true;
			},
		});

		const req = socket.sent.find((f: unknown[]) => f[0] === "REQ");
		expect(req).toEqual(["REQ", sub.id, { kinds: [9], "#h": ["room-1"] }]);

		const fakeEvent = finalizeEvent({ kind: 9, created_at: 5, tags: [["h", "room-1"]], content: "working" }, SECRET);
		socket.receive(["EVENT", sub.id, fakeEvent]);
		socket.receive(["EOSE", sub.id]);
		await Promise.resolve();
		expect(events.map((e) => e.id)).toEqual([fakeEvent.id]);
		expect(eose).toBe(true);

		sub.close();
		expect(socket.sent.some((f: unknown[]) => f[0] === "CLOSE" && f[1] === sub.id)).toBe(true);
	});

	it("drops events that fail signature verification instead of delivering them", async () => {
		const { client, socket } = await connectedClient();
		const events: Event[] = [];
		const warnings: unknown[] = [];
		const clientWithLogger = new BuzzClient({
			url: "ws://buzz.test",
			signer,
			logger: { warn: (message: string, meta?: unknown) => warnings.push({ message, meta }) },
		});
		const done = clientWithLogger.connect();
		sockets[sockets.length - 1]!.openAnd(["AUTH", "c"]);
		await done;
		const ws = sockets[sockets.length - 1]!;
		const sub = clientWithLogger.subscribe({ kinds: [9], "#h": ["r"] }, { onevent: (e) => { events.push(e); } });

		// A well-signed event reaches the handler…
		const signed = finalizeEvent({ kind: 9, created_at: 5, tags: [["h", "r"]], content: "hi" }, SECRET);
		ws.receive(["EVENT", sub.id, signed]);
		// …and a FORGED one does not: the content was mutated after signing, so
		// neither its id nor its signature matches what the frame claims.
		const forged = finalizeEvent({ kind: 9, created_at: 6, tags: [["h", "r"]], content: "hi" }, SECRET);
		const tampered = { ...forged, content: "forge any author you like", id: forged.id, sig: forged.sig };
		ws.receive(["EVENT", sub.id, tampered]);
		// Not an event at all — also dropped, not crashed on.
		ws.receive(["EVENT", sub.id, { garbage: true }]);

		await Promise.resolve();
		expect(events.map((e) => e.id)).toEqual([signed.id]);
		expect(warnings.some((w) => typeof w === "object" && w !== null && "message" in w && String((w as { message: unknown }).message).includes("failed signature verification"))).toBe(true);
		clientWithLogger.close();
		client.close();
	});

	it("rejects a relay-replayed id+sig over mutated content, even on a verify-cache hit", async () => {
		const client = new BuzzClient({ url: "ws://buzz.test", signer });
		const done = client.connect();
		sockets[0]!.openAnd(["AUTH", "c"]);
		await done;
		const events: Event[] = [];
		const sub = client.subscribe({ kinds: [9], "#h": ["r"] }, { onevent: (e) => { events.push(e); } });

		// A genuinely signed event is verified once and cached by id…
		const signed = finalizeEvent({ kind: 9, created_at: 7, tags: [["h", "r"]], content: "real" }, SECRET);
		sockets[0]!.receive(["EVENT", sub.id, signed]);
		// …then a relay that replays THAT id and signature with changed content
		// must still be dropped: the cache vouches for the signature over the id,
		// not for whatever content this frame carries.
		const tampered = { ...signed, content: "forged while the id and sig ride along" };
		expect(tampered.id).toBe(signed.id);
		sockets[0]!.receive(["EVENT", sub.id, tampered]);

		await Promise.resolve();
		expect(events.map((e) => e.id)).toEqual([signed.id]);
		client.close();
	});

	it("re-issues a REQ closed with auth-required after the challenge is answered", async () => {
		const client = new BuzzClient({ url: "ws://buzz.test", signer });
		const done = client.connect();
		// A relay that requires auth but did not challenge on open: the REQ goes
		// out unauthenticated, is CLOSED with auth-required, THEN the challenge
		// arrives (Buzz's answer path re-issues it).
		sockets[0]!.onopen?.();
		// Grace hasn't fired; force the challenge now.
		sockets[0]!.receive(["AUTH", "late-challenge"]);
		await done;
		const events: Event[] = [];
		client.subscribe({ kinds: [9], "#h": ["r"] }, { onevent: (e) => { events.push(e); } });
		const reqCount = () => sockets[0]!.sent.filter((f: unknown[]) => f[0] === "REQ").length;
		expect(reqCount()).toBe(1);
		sockets[0]!.receive(["CLOSED", sockets[0]!.lastFrame[1], "auth-required: not authenticated"]);
		// The CLOSED handler sees authed=true and re-issues once.
		expect(reqCount()).toBe(2);
	});

	it("carries the NIP-OA owner attestation on the AUTH event when minted", async () => {
		const attestation = mintOwnerAttestation(getPublicKey(SECRET), OWNER_SECRET_HEX, "kind=9");
		const client = new BuzzClient({ url: "ws://buzz.test:3000", signer, ownerAttestation: attestation });
		const done = client.connect();
		sockets[0]!.openAnd(["AUTH", "c-oa"]);
		await done;

		const event = authEvent();
		expect(event).toBeDefined();
		const tag = event!.tags.find((t) => t[0] === "auth");
		expect(tag).toEqual(["auth", attestation.owner, "kind=9", attestation.sig]);
		// the standard tags stay intact
		expect(authFrame()).toMatchObject({ kind: AUTH_KIND, challenge: "c-oa", relay: "ws://buzz.test:3000" });
	});

	it("omits the auth tag when no attestation is configured", async () => {
		const client = new BuzzClient({ url: "ws://buzz.test", signer });
		const done = client.connect();
		sockets[0]!.openAnd(["AUTH", "c-plain"]);
		await done;
		expect(authEvent()!.tags.some((t) => t[0] === "auth")).toBe(false);
	});
});

describe("NIP-OA owner attestation (minting)", () => {
	const OWNER_SECRET_HEX = "11".repeat(32);
	it("mints a verifiable attestation bound to the agent key", () => {
		const att = mintOwnerAttestation(getPublicKey(SECRET), OWNER_SECRET_HEX, "kind=9");
		expect(att.owner).not.toBe(getPublicKey(SECRET));
		// the tag must satisfy the shape the relay's gate validates
		expect(att.sig).toMatch(/^[0-9a-f]{128}$/);
	});
});

describe("TLS trust material", () => {
	it("passes the CA option to the socket when the relay URL is wss", async () => {
		// The fake's constructor records its second argument.
		const seen: unknown[] = [];
		const recording = class extends FakeSocket {
			constructor(url: string, options?: unknown) {
				super(url);
				seen.push(options);
			}
		};
		const client = new BuzzClient({
			url: "wss://relay.test",
			signer,
			wsImpl: recording,
			ca: "-----BEGIN CERTIFICATE-----\nfake\n-----END CERTIFICATE-----",
		});
		const done = client.connect();
		sockets[0]!.openAnd(["AUTH", "c"]);
		await done;
		expect(seen[0]).toEqual({ ca: "-----BEGIN CERTIFICATE-----\nfake\n-----END CERTIFICATE-----" });
		client.close();
	});

	it("passes no socket options when no CA is configured", async () => {
		const seen: unknown[] = [];
		const recording = class extends FakeSocket {
			constructor(url: string, options?: unknown) {
				super(url);
				seen.push(options);
			}
		};
		const client = new BuzzClient({ url: "ws://relay.test", signer, wsImpl: recording });
		const done = client.connect();
		sockets[0]!.openAnd(["AUTH", "c"]);
		await done;
		expect(seen[0]).toBeUndefined();
		client.close();
	});
});

describe("BuzzClient reconnect", () => {
	it("reconnects with backoff, re-authenticates, and re-issues subscriptions", async () => {
		vi.useFakeTimers();
		const client = new BuzzClient({ url: "ws://buzz.test", signer });
		const done = client.connect();
		sockets[0]!.openAnd(["AUTH", "c"]);
		await done;

		const events: Event[] = [];
		const sub = client.subscribe({ kinds: [9], "#h": ["room-9"] }, { onevent: (e) => { events.push(e); } });
		expect(sockets.length).toBe(1);

		// The relay restarts mid-exchange: the socket dies.
		sockets[0]!.closedByTest = true;
		sockets[0]!.onclose?.();
		expect(client.isOpen).toBe(false);

		// Backoff (1s base) fires a new dial.
		vi.advanceTimersByTime(1_100);
		expect(sockets.length).toBe(2);
		sockets[1]!.openAnd(["AUTH", "c-2"]);
		await vi.advanceTimersByTimeAsync(0);

		// The same subscription is re-issued on the NEW socket with the SAME filter.
		const reissued = sockets[1]!.sent.find((f: unknown[]) => f[0] === "REQ");
		expect(reissued).toEqual(["REQ", sub.id, { kinds: [9], "#h": ["room-9"] }]);

		// Live events flow again through the original handlers.
		const fakeEvent = finalizeEvent({ kind: 9, created_at: 6, tags: [["h", "room-9"]], content: "back" }, SECRET);
		sockets[1]!.receive(["EVENT", sub.id, fakeEvent]);
		await Promise.resolve();
		expect(events.map((e) => e.id)).toEqual([fakeEvent.id]);
		expect(client.isAuthenticated).toBe(true);
	}, 10_000);

	it("does not reconnect after close()", async () => {
		vi.useFakeTimers();
		const client = new BuzzClient({ url: "ws://buzz.test", signer });
		const done = client.connect();
		sockets[0]!.openAnd(["AUTH", "c"]);
		await done;
		client.close();
		vi.advanceTimersByTime(30_000);
		expect(sockets.length).toBe(1);
	});

	it("backs off exponentially across repeated failed dials", async () => {
		vi.useFakeTimers();
		const client = new BuzzClient({ url: "ws://buzz.test", signer });
		const done = client.connect();
		sockets[0]!.openAnd(["AUTH", "c"]);
		await done;
		client.subscribe({ kinds: [9], "#h": ["r"] }, { onevent: vi.fn() });

		// Each dial fails fast: the socket opens then errors (a refused relay).
		// Backoff doubles: 1s, 2s, 4s.
		for (const [delay, expectedSockets] of [
			[1_100, 2],
			[2_100, 3],
			[4_100, 4],
		] as const) {
			sockets[sockets.length - 1]!.closedByTest = true;
			sockets[sockets.length - 1]!.onclose?.();
			expect(sockets.length).toBe(expectedSockets - 1);
			vi.advanceTimersByTime(delay);
			expect(sockets.length).toBe(expectedSockets);
			sockets[sockets.length - 1]!.openAnd();
			sockets[sockets.length - 1]!.onerror?.(new Error("econnrefused"));
			await vi.advanceTimersByTimeAsync(0);
		}
	}, 10_000);
});
