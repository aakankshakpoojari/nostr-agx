import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket, { type RawData } from "ws";
import { startRelay, type RelayEvent, type RunningRelay } from "./server.js";

const relays: RunningRelay[] = [];
const sockets: WebSocket[] = [];

afterEach(async () => {
	for (const socket of sockets.splice(0)) {
		socket.terminate();
	}
	await Promise.all(relays.splice(0).map((relay) => relay.close()));
});

async function connect(port: number): Promise<WebSocket> {
	const socket = new WebSocket(`ws://127.0.0.1:${port}`);
	sockets.push(socket);
	await new Promise<void>((resolve, reject) => {
		socket.once("open", resolve);
		socket.once("error", reject);
	});
	return socket;
}

function nextMessage(socket: WebSocket, timeoutMs = 1_000): Promise<unknown[]> {
	return new Promise((resolve, reject) => {
		const cleanup = () => {
			clearTimeout(timer);
			socket.off("message", onMessage);
			socket.off("error", onError);
		};
		const timer = setTimeout(() => {
			cleanup();
			reject(new Error("timed out waiting for relay message"));
		}, timeoutMs);
		const onMessage = (data: RawData) => {
			cleanup();
			try {
				resolve(JSON.parse(data.toString()) as unknown[]);
			} catch (error) {
				reject(error);
			}
		};
		const onError = (error: Error) => {
			cleanup();
			reject(error);
		};
		socket.once("message", onMessage);
		socket.once("error", onError);
	});
}

function publish(socket: WebSocket, event: RelayEvent): Promise<unknown[]> {
	const response = nextMessage(socket);
	socket.send(JSON.stringify(["EVENT", event]));
	return response;
}

function signEvent(
	sk: Uint8Array,
	partial: { kind: number; created_at: number; tags?: string[][]; content?: string },
): RelayEvent {
	const { id, pubkey, created_at, kind, tags, content, sig } = finalizeEvent(
		{
			kind: partial.kind,
			created_at: partial.created_at,
			tags: partial.tags ?? [],
			content: partial.content ?? "",
		},
		sk,
	);
	return { id, pubkey, created_at, kind, tags, content, sig };
}

function makeEvent(recipient: string, content = ""): RelayEvent {
	const sk = generateSecretKey();
	return signEvent(sk, {
		kind: 1059,
		created_at: Math.floor(Date.now() / 1_000),
		tags: [["p", recipient]],
		content,
	});
}

describe("development relay subscriptions", () => {
	it("delivers matching published events until the client closes the subscription", async () => {
		const relay = await startRelay({ port: 0 });
		relays.push(relay);
		const subscriber = await connect(relay.port);
		const publisher = await connect(relay.port);

		subscriber.send(
			JSON.stringify([
				"REQ",
				"inbox",
				{ kinds: [1059], "#p": ["recipient"] },
			]),
		);
		expect(await nextMessage(subscriber)).toEqual(["EOSE", "inbox"]);

		const noOtherRecipient = expect(
			nextMessage(subscriber, 50),
		).rejects.toThrow("timed out");
		const otherEvent = makeEvent("other");
		expect(
			await publish(publisher, otherEvent),
		).toEqual(["OK", otherEvent.id, true, ""]);
		await noOtherRecipient;

		const matching = makeEvent("recipient");
		const liveEvent = nextMessage(subscriber);
		await publish(publisher, matching);
		expect(await liveEvent).toEqual([
			"EVENT",
			"inbox",
			matching,
		]);

		subscriber.send(JSON.stringify(["CLOSE", "inbox"]));
		expect(await nextMessage(subscriber)).toEqual(["CLOSED", "inbox", ""]);
		const noPostCloseEvent = expect(
			nextMessage(subscriber, 50),
		).rejects.toThrow("timed out");
		await publish(publisher, makeEvent("recipient", "after-close"));
		await noPostCloseEvent;
	});

	it("rejects unsigned or tampered events with OK false invalid", async () => {
		const relay = await startRelay({ port: 0 });
		relays.push(relay);
		const client = await connect(relay.port);

		const sk = generateSecretKey();
		const pk = getPublicKey(sk);
		const unsigned: RelayEvent = {
			id: "forged-id",
			pubkey: pk,
			created_at: 200,
			kind: 11337,
			tags: [],
			content: "forged",
			sig: "",
		};
		const forgedRes = await publish(client, unsigned);
		expect(forgedRes[0]).toBe("OK");
		expect(forgedRes[1]).toBe("forged-id");
		expect(forgedRes[2]).toBe(false);
		expect(String(forgedRes[3])).toMatch(/^invalid:/);

		const valid = signEvent(sk, { kind: 11337, created_at: 100, content: "real" });
		const tampered: RelayEvent = { ...valid, content: "tampered" };
		const tamperedRes = await publish(client, tampered);
		expect(tamperedRes[2]).toBe(false);
		expect(String(tamperedRes[3])).toMatch(/^invalid:/);

		expect(relay.events()).toEqual([]);
	});

	it("deduplicates by event id and replaces NIP-01 replaceable events (11337, 10002)", async () => {
		const relay = await startRelay({ port: 0 });
		relays.push(relay);
		const client = await connect(relay.port);

		const skA = generateSecretKey();
		const pkA = getPublicKey(skA);
		const skB = generateSecretKey();
		const pkB = getPublicKey(skB);

		const cardV1 = signEvent(skA, { kind: 11337, created_at: 100, content: "v1" });
		const cardV2 = signEvent(skA, { kind: 11337, created_at: 200, content: "v2" });
		const cardStale = signEvent(skA, { kind: 11337, created_at: 150, content: "stale" });
		const cardOtherAgent = signEvent(skB, { kind: 11337, created_at: 100, content: "b" });

		expect(await publish(client, cardV1)).toEqual(["OK", cardV1.id, true, ""]);
		// NIP-01: exact duplicate id returns OK true with "duplicate: ...".
		const dupRes = await publish(client, cardV1);
		expect(dupRes[2]).toBe(true);
		expect(String(dupRes[3])).toMatch(/^duplicate:/);
		// Newer card replaces older card for same (pubkey, kind).
		expect(await publish(client, cardV2)).toEqual(["OK", cardV2.id, true, ""]);
		// Older card arriving late does not replace newer card and returns OK false duplicate.
		const staleRes = await publish(client, cardStale);
		expect(staleRes[2]).toBe(false);
		expect(String(staleRes[3])).toMatch(/^duplicate:/);
		// Different pubkey is unaffected.
		expect(await publish(client, cardOtherAgent)).toEqual(["OK", cardOtherAgent.id, true, ""]);

		// Same created_at tie-breaker: lowest id wins.
		const tieA = signEvent(skA, { kind: 11337, created_at: 300, content: "tie-a" });
		const tieB = signEvent(skA, { kind: 11337, created_at: 300, content: "tie-b" });
		const [lowerId, higherId] = tieA.id < tieB.id ? [tieA, tieB] : [tieB, tieA];
		expect(await publish(client, higherId)).toEqual(["OK", higherId.id, true, ""]);
		expect(await publish(client, lowerId)).toEqual(["OK", lowerId.id, true, ""]);
		const higherRetry = await publish(client, higherId);
		expect(higherRetry[2]).toBe(false);
		expect(String(higherRetry[3])).toMatch(/^duplicate:/);

		expect(relay.byAuthor(pkA, 11337).map((e) => e.id)).toEqual([lowerId.id]);
		expect(relay.byAuthor(pkB, 11337).map((e) => e.id)).toEqual([cardOtherAgent.id]);
	});

	it("applies NIP-09 kind-5 e-tag and a-tag deletions, blocks republishing deleted events, and never deletes kind 5", async () => {
		const relay = await startRelay({ port: 0 });
		relays.push(relay);
		const client = await connect(relay.port);

		const skA = generateSecretKey();
		const pkA = getPublicKey(skA);
		const skB = generateSecretKey();

		const cardA = signEvent(skA, { kind: 11337, created_at: 100, content: "a" });
		const cardB = signEvent(skB, { kind: 11337, created_at: 100, content: "b" });
		await publish(client, cardA);
		await publish(client, cardB);

		// Deletion by agent-b targeting agent-a's event must NOT delete cardA.
		const wrongAuthorDel = signEvent(skB, {
			kind: 5,
			created_at: 200,
			tags: [["e", cardA.id], ["a", `11337:${pkA}:`]],
		});
		await publish(client, wrongAuthorDel);
		expect(relay.byAuthor(pkA, 11337).map((e) => e.id)).toEqual([cardA.id]);

		// Valid e-tag deletion by agent-a removes cardA and prevents republishing it.
		const validEDel = signEvent(skA, {
			kind: 5,
			created_at: 200,
			tags: [["e", cardA.id]],
		});
		expect(await publish(client, validEDel)).toEqual(["OK", validEDel.id, true, ""]);
		expect(relay.byAuthor(pkA, 11337)).toEqual([]);
		const republishRes = await publish(client, cardA);
		expect(republishRes[2]).toBe(false);
		expect(String(republishRes[3])).toMatch(/^deleted:/);

		// NIP-09: a kind 5 cannot delete another kind 5.
		const delOnDel = signEvent(skA, {
			kind: 5,
			created_at: 250,
			tags: [["e", validEDel.id]],
		});
		await publish(client, delOnDel);
		expect(relay.byAuthor(pkA, 5).map((e) => e.id)).toContain(validEDel.id);

		// a-tag deletion removes matching replaceable/parameterized events at <= deletion.created_at
		// and rejects stale republishes, while allowing newer events after deletion.created_at.
		const paramV1 = signEvent(skA, {
			kind: 30000,
			created_at: 300,
			tags: [["d", "slug-1"]],
			content: "p1",
		});
		await publish(client, paramV1);
		const aDel = signEvent(skA, {
			kind: 5,
			created_at: 350,
			tags: [["a", `30000:${pkA}:slug-1`]],
		});
		await publish(client, aDel);
		expect(relay.byAuthor(pkA, 30000)).toEqual([]);

		const staleParam = signEvent(skA, {
			kind: 30000,
			created_at: 350,
			tags: [["d", "slug-1"]],
			content: "stale",
		});
		const staleParamRes = await publish(client, staleParam);
		expect(staleParamRes[2]).toBe(false);
		expect(String(staleParamRes[3])).toMatch(/^deleted:/);

		const newerParam = signEvent(skA, {
			kind: 30000,
			created_at: 351,
			tags: [["d", "slug-1"]],
			content: "newer",
		});
		expect(await publish(client, newerParam)).toEqual(["OK", newerParam.id, true, ""]);
		expect(relay.byAuthor(pkA, 30000).map((e) => e.id)).toEqual([newerParam.id]);
	});
});
