import { WebSocketServer, type WebSocket } from "ws";
import type { Event } from "nostr-tools";

/**
 * A mock Buzz relay for the room e2e: enough NIP-42 + NIP-01 + NIP-29 shape to
 * exercise the built CLI's `agx room …` commands without a network.
 *
 * - sends a NIP-42 AUTH challenge as soon as the socket opens (Buzz's behaviour);
 * - refuses EVENTs from an unauthenticated socket with `auth-required:` and
 *   refuses events whose pubkey does not match the authenticated identity;
 * - accepts group events (9007/9000/9/9002/…), answers OK, and for kind 9000
 *   replies with Buzz's `members: {…}` JSON report;
 * - serves `#h`-scoped REQs from the stored events and fans out live events;
 * - records every stored event for the test to assert on.
 */

export interface MockBuzzRelay {
	port: number;
	url: string;
	/** Every accepted event, in arrival order. */
	storedEvents(): Event[];
	/** Every kind:22242 AUTH event the relay accepted. */
	authEvents(): Event[];
	/** Refuse these pubkeys in kind 9000 reports (they land in `rejected`). */
	refuseInStaffReport(pubkeyHex: string): void;
	/** Live REQ subscriptions, across every connection. */
	subscriptionCount(): number;
	/** Cut every connection that holds a subscription, as a network drop would. */
	dropSubscribers(): void;
	/** End every live subscription with CLOSED, as Buzz does to a removed member. */
	endSubscriptions(reason: string): void;
	close(): Promise<void>;
}

interface Subscription {
	id: string;
	filter: { kinds?: number[]; "#h"?: string[] };
	socket: WebSocket;
}

export function startMockBuzzRelay(): Promise<MockBuzzRelay> {
	return new Promise((resolve) => {
		const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
		const stored: Event[] = [];
		const auths: Event[] = [];
		const rejected: string[] = [];
		const subscriptions = new Map<WebSocket, Subscription[]>();

		wss.on("connection", (socket: WebSocket) => {
			const challenge = `challenge-${Math.random().toString(36).slice(2)}`;
			let authPubkey: string | null = null;
			const subs: Subscription[] = [];
			subscriptions.set(socket, subs);

			// Buzz challenges the client immediately after the upgrade.
			socket.send(JSON.stringify(["AUTH", challenge]));

			socket.on("message", (data: Buffer) => {
				let frame: unknown[];
				try {
					frame = JSON.parse(data.toString()) as unknown[];
				} catch {
					return;
				}
				const type = frame[0];
				if (type === "AUTH") {
					const event = frame[1] as Event;
					const challengeTag = event.tags?.find((t) => t[0] === "challenge")?.[1];
					if (event.kind === 22242 && challengeTag === challenge) {
						authPubkey = event.pubkey;
						auths.push(event);
					}
					return;
				}
				if (type === "EVENT") {
					const event = frame[1] as Event;
					if (authPubkey === null) {
						socket.send(JSON.stringify(["OK", event.id, false, "auth-required: not authenticated"]));
						return;
					}
					if (event.pubkey !== authPubkey) {
						socket.send(JSON.stringify(["OK", event.id, false, "invalid: event pubkey does not match authenticated identity"]));
						return;
					}
					stored.push(event);
					// Kind 9000 carries Buzz's per-person report in the OK message;
					// every p tag is added unless the test asked for a refusal.
					let message = "";
					if (event.kind === 9000) {
						const added = event.tags
							.filter((t) => t[0] === "p" && !rejected.includes(t[1] as string))
							.map((t) => t[1] as string);
						const refused = event.tags.filter((t) => t[0] === "p" && rejected.includes(t[1] as string));
						const report: Record<string, unknown> = {};
						if (added.length > 0) {
							report.added = added;
						}
						if (refused.length > 0) {
							report.rejected = refused.map((t) => ({ reason: "restricted: not admitted", pubkeys: [t[1]] }));
						}
						message = `members: ${JSON.stringify(report)}`;
					}
					socket.send(JSON.stringify(["OK", event.id, true, message]));
					// Fan out to live subscriptions of every connection.
					for (const [_, peerSubs] of subscriptions) {
						for (const sub of peerSubs) {
							if (matches(sub.filter, event)) {
								sub.socket.send(JSON.stringify(["EVENT", sub.id, event]));
							}
						}
					}
					return;
				}
				if (type === "REQ") {
					const id = frame[1] as string;
					const filter = frame[2] as Subscription["filter"];
					const sub: Subscription = { id, filter, socket };
					subs.push(sub);
					for (const event of stored) {
						if (matches(filter, event)) {
							socket.send(JSON.stringify(["EVENT", id, event]));
						}
					}
					socket.send(JSON.stringify(["EOSE", id]));
					return;
				}
				if (type === "CLOSE") {
					const id = frame[1] as string;
					const index = subs.findIndex((s) => s.id === id);
					if (index !== -1) {
						subs.splice(index, 1);
					}
				}
			});

			socket.on("close", () => {
				subscriptions.delete(socket);
			});
		});

		wss.on("listening", () => {
			const address = wss.address();
			const port = typeof address === "object" && address !== null ? address.port : 0;
			resolve({
				port,
				url: `ws://127.0.0.1:${port}`,
				storedEvents: () => [...stored],
				authEvents: () => [...auths],
				refuseInStaffReport: (pubkeyHex: string) => rejected.push(pubkeyHex),
				subscriptionCount: () => [...subscriptions.values()].reduce((count, subs) => count + subs.length, 0),
				endSubscriptions: (reason: string) => {
					for (const [socket, subs] of subscriptions) {
						for (const sub of subs.splice(0)) {
							socket.send(JSON.stringify(["CLOSED", sub.id, reason]));
						}
					}
				},
				dropSubscribers: () => {
					for (const [socket, subs] of subscriptions) {
						if (subs.length > 0) {
							subscriptions.delete(socket);
							socket.terminate();
						}
					}
				},
				close: () =>
					new Promise((resolveClose) => {
						for (const [socket] of subscriptions) {
							socket.terminate();
						}
						wss.close(() => resolveClose());
					}),
			});
		});
	});
}

/** Does one REQ filter match one event? Only what the room client sends. */
function matches(filter: Subscription["filter"], event: Event): boolean {
	if (filter.kinds && !filter.kinds.includes(event.kind)) {
		return false;
	}
	if (filter["#h"]) {
		const h = event.tags.find((t) => t[0] === "h")?.[1];
		if (!h || !filter["#h"].includes(h)) {
			return false;
		}
	}
	return true;
}
