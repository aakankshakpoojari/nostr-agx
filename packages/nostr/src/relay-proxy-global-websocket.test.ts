import WebSocket, { type ClientOptions } from "ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProxyWebSocket, wrapWebSocket } from "./relay-proxy";
import {
	type ConnectWatch,
	type FakeSocks5,
	startFakeSocks5,
	startTcpListener,
	type TcpListener,
	watchConnects,
} from "./test-net";

// A program on a runtime without a WebSocket of its own (Node 20), or one that
// wants `ws` everywhere, sets `globalThis.WebSocket` to the `ws` class. What
// sits there is then not the runtime's class: it takes the proxy agent as it
// always does, and has to be accepted with a relay proxy.

let relay: TcpListener;
let proxy: FakeSocks5;
let watch: ConnectWatch;

beforeEach(async () => {
	relay = await startTcpListener();
	proxy = await startFakeSocks5();
	watch = watchConnects();
	vi.stubGlobal("WebSocket", WebSocket);
});

afterEach(async () => {
	watch.stop();
	vi.unstubAllGlobals();
	await relay.close();
	await proxy.close();
});

/** A subclass that adds an option of its own and keeps the caller's. */
class TimeoutWebSocket extends WebSocket {
	constructor(
		address: string | URL,
		protocols?: string | string[],
		options?: ClientOptions,
	) {
		super(address, protocols, { ...options, handshakeTimeout: 5_000 });
	}
}

describe("the ws class set as globalThis.WebSocket", () => {
	it.each([
		["the ws class itself", WebSocket],
		["a subclass of it", TimeoutWebSocket],
	])("%s is accepted with a relay proxy and dials through it", async (_name, base) => {
		const Wrapped = (await createProxyWebSocket(
			`socks5://127.0.0.1:${proxy.port}`,
			base,
		)) as typeof WebSocket;
		const socket = new Wrapped(`ws://127.0.0.1:${relay.port}`);
		socket.on("error", () => {});

		await proxy.waitForRequests(1);
		expect(watch.to(relay.port)).toBe(0);
		expect(await relay.settle()).toBe(0);
		socket.terminate();
	});

	it("is accepted by wrapWebSocket when no class is given and the global one is used", () => {
		expect(() =>
			wrapWebSocket(undefined, { agent: { addRequest() {} } }),
		).not.toThrow();
		expect(watch.network).toBe(0);
	});
});
