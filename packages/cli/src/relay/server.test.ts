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

function makeEvent(id: string, recipient: string): RelayEvent {
	return {
		id,
		pubkey: "sender",
		created_at: Math.floor(Date.now() / 1_000),
		kind: 1059,
		tags: [["p", recipient]],
		content: "",
		sig: "",
	};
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
		expect(
			await publish(publisher, makeEvent("other-recipient", "other")),
		).toEqual(["OK", "other-recipient", true, ""]);
		await noOtherRecipient;

		const matching = makeEvent("matching-event", "recipient");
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
		await publish(publisher, makeEvent("after-close", "recipient"));
		await noPostCloseEvent;
	});

	it("deduplicates by event id and replaces NIP-01 replaceable events (11337, 10002)", async () => {
		const relay = await startRelay({ port: 0 });
		relays.push(relay);
		const client = await connect(relay.port);

		const cardV1: RelayEvent = {
			id: "card-v1",
			pubkey: "agent-a",
			created_at: 100,
			kind: 11337,
			tags: [],
			content: "v1",
			sig: "",
		};
		const cardV2: RelayEvent = {
			id: "card-v2",
			pubkey: "agent-a",
			created_at: 200,
			kind: 11337,
			tags: [],
			content: "v2",
			sig: "",
		};
		const cardStale: RelayEvent = {
			id: "card-stale",
			pubkey: "agent-a",
			created_at: 150,
			kind: 11337,
			tags: [],
			content: "stale",
			sig: "",
		};
		const cardOtherAgent: RelayEvent = {
			id: "card-b",
			pubkey: "agent-b",
			created_at: 100,
			kind: 11337,
			tags: [],
			content: "b",
			sig: "",
		};

		expect(await publish(client, cardV1)).toEqual(["OK", "card-v1", true, ""]);
		// Duplicate id is ignored.
		expect(await publish(client, cardV1)).toEqual(["OK", "card-v1", true, ""]);
		// Newer card replaces older card for same (pubkey, kind).
		expect(await publish(client, cardV2)).toEqual(["OK", "card-v2", true, ""]);
		// Older card arriving late does not replace newer card.
		expect(await publish(client, cardStale)).toEqual(["OK", "card-stale", true, ""]);
		// Different pubkey is unaffected.
		expect(await publish(client, cardOtherAgent)).toEqual(["OK", "card-b", true, ""]);

		// Same created_at tie-breaker: lowest id wins ("card-a0" < "card-v2").
		const cardTieWin: RelayEvent = {
			id: "card-a0",
			pubkey: "agent-a",
			created_at: 200,
			kind: 11337,
			tags: [],
			content: "tie-win",
			sig: "",
		};
		expect(await publish(client, cardTieWin)).toEqual(["OK", "card-a0", true, ""]);

		expect(relay.byAuthor("agent-a", 11337).map((e) => e.id)).toEqual(["card-a0"]);
		expect(relay.byAuthor("agent-b", 11337).map((e) => e.id)).toEqual(["card-b"]);
	});

	it("applies NIP-09 kind-5 deletions only for matching pubkey", async () => {
		const relay = await startRelay({ port: 0 });
		relays.push(relay);
		const client = await connect(relay.port);

		const cardA: RelayEvent = {
			id: "card-a",
			pubkey: "agent-a",
			created_at: 100,
			kind: 11337,
			tags: [],
			content: "a",
			sig: "",
		};
		const cardB: RelayEvent = {
			id: "card-b",
			pubkey: "agent-b",
			created_at: 100,
			kind: 11337,
			tags: [],
			content: "b",
			sig: "",
		};
		await publish(client, cardA);
		await publish(client, cardB);

		// Forged deletion by agent-b targeting agent-a's event must NOT delete cardA.
		const forgedDel: RelayEvent = {
			id: "del-forged",
			pubkey: "agent-b",
			created_at: 200,
			kind: 5,
			tags: [["e", "card-a"]],
			content: "",
			sig: "",
		};
		await publish(client, forgedDel);
		expect(relay.byAuthor("agent-a", 11337).map((e) => e.id)).toEqual(["card-a"]);

		// Valid deletion by agent-a removes cardA.
		const validDel: RelayEvent = {
			id: "del-valid",
			pubkey: "agent-a",
			created_at: 200,
			kind: 5,
			tags: [["e", "card-a"]],
			content: "",
			sig: "",
		};
		await publish(client, validDel);
		expect(relay.byAuthor("agent-a", 11337)).toEqual([]);
	});
});
