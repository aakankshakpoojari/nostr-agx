import http, { createServer, type RequestListener, type Server } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { askRelayVersion, localRelayHttpUrl } from "./relay-information";

const servers: Server[] = [];

afterEach(async () => {
	await Promise.all(
		servers.splice(0).map(
			(server) =>
				new Promise<void>((resolve) => {
					server.closeAllConnections();
					server.close(() => resolve());
				}),
		),
	);
});

async function serve(listener: RequestListener): Promise<string> {
	const server = createServer(listener);
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
}

const AGX = "https://github.com/ellavox-ai/nostr-agx";

describe("localRelayHttpUrl", () => {
	it.each([
		["ws://127.0.0.1:7447", "http://127.0.0.1:7447/"],
		["ws://127.0.0.1:7447/", "http://127.0.0.1:7447/"],
		["ws://127.0.0.1:7447/relay", "http://127.0.0.1:7447/relay"],
		["ws://127.0.0.1:7447/relay?x=1#frag", "http://127.0.0.1:7447/relay?x=1"],
		["ws://localhost:7447", "http://localhost:7447/"],
		["ws://[::1]:7447", "http://[::1]:7447/"],
		["ws://127.0.0.1", "http://127.0.0.1/"],
	])("turns %s into %s", (relay, url) => {
		expect(localRelayHttpUrl(relay)).toBe(url);
	});

	it.each([
		["wss://localhost:7447"],
		["ws://user:secret@127.0.0.1:7447"],
		["ws://relay.example.com"],
		["ws://127.0.0.1.example.test:7447"],
		["ws://127.0.0.1@example.test:7447"],
		["ws://192.168.1.20:7447"],
		["http://127.0.0.1:7447"],
		["not a url"],
	])("leaves %s alone", (relay) => {
		expect(localRelayHttpUrl(relay)).toBeNull();
	});
});

describe("askRelayVersion", () => {
	it("reads the version of an agx relay", async () => {
		const url = await serve((_req, res) => {
			res.setHeader("content-type", "application/nostr+json");
			res.end(JSON.stringify({ software: AGX, version: "0.0.1" }));
		});
		expect(await askRelayVersion(url, 500)).toEqual({ kind: "agx", version: "0.0.1" });
	});

	it("asks the way NIP-11 says to", async () => {
		let seen = "";
		const url = await serve((req, res) => {
			seen = `${req.method} ${req.headers.accept}`;
			res.end("{}");
		});
		await askRelayVersion(url, 500);
		expect(seen).toBe("GET application/nostr+json");
	});

	it("says so when the relay is some other software", async () => {
		const url = await serve((_req, res) =>
			res.end(JSON.stringify({ software: "https://example.test/relay", version: "0.0.1" })),
		);
		expect(await askRelayVersion(url, 500)).toEqual({ kind: "other" });
	});

	it("does not take a version it cannot read", async () => {
		const url = await serve((_req, res) =>
			res.end(JSON.stringify({ software: AGX, version: "\u001b[31mnewest" })),
		);
		expect(await askRelayVersion(url, 500)).toEqual({ kind: "agx", version: undefined });
	});

	const otherAnswers: Array<[string, RequestListener]> = [
		[
			"an error page",
			(_req, res) => {
				res.statusCode = 404;
				res.end("not here");
			},
		],
		["something that is not JSON", (_req, res) => res.end("<html>")],
		["JSON that is not an object", (_req, res) => res.end("[1,2]")],
	];
	it.each(otherAnswers)("treats %s as another kind of relay", async (_label, listener) => {
		const url = await serve(listener);
		expect(await askRelayVersion(url, 500)).toEqual({ kind: "other" });
	});

	// A string, a number or a list has no `software` of its own, so each is lent one for
	// the length of the test: only the plain-object check then keeps it from being read.
	const notPlainObjects: Array<[string, string, object]> = [
		["a string", '"agx"', String.prototype],
		["a number", "7", Number.prototype],
		["a list", "[]", Array.prototype],
	];
	it.each(notPlainObjects)(
		"does not read %s as a relay document",
		async (_label, body, prototype) => {
			const url = await serve((_req, res) => res.end(body));
			Object.defineProperty(prototype, "software", { value: AGX, configurable: true });
			try {
				expect(await askRelayVersion(url, 500)).toEqual({ kind: "other" });
			} finally {
				Reflect.deleteProperty(prototype, "software");
			}
		},
	);

	it("settles a document that is only null without waiting for the time limit", async () => {
		const url = await serve((_req, res) => res.end("null"));
		const started = Date.now();
		expect(await askRelayVersion(url, 10_000)).toEqual({ kind: "other" });
		expect(Date.now() - started).toBeLessThan(4000);
	});

	it("says so when nothing is answered in time", async () => {
		const url = await serve(() => {
			// An agx relay from before this check answers nothing to a plain request.
		});
		expect(await askRelayVersion(url, 200)).toEqual({ kind: "unanswered" });
	});

	it("says so when the answer starts but never finishes", async () => {
		const url = await serve((_req, res) => {
			res.writeHead(200, { "content-type": "application/nostr+json" });
			res.write(`{"software":"${AGX}",`);
		});
		expect(await askRelayVersion(url, 200)).toEqual({ kind: "other" });
	});

	it("reads an answer of exactly 16 KB and no more", async () => {
		const document = (bytes: number) => {
			const head = `{"software":"${AGX}","version":"0.0.1","pad":"`;
			return head + "x".repeat(bytes - head.length - 2) + `"}`;
		};
		const exactly = await serve((_req, res) => res.end(document(16 * 1024)));
		expect(await askRelayVersion(exactly, 500)).toEqual({ kind: "agx", version: "0.0.1" });
		const oneMore = await serve((_req, res) => res.end(document(16 * 1024 + 1)));
		expect(await askRelayVersion(oneMore, 500)).toEqual({ kind: "other" });
	});

	it("closes its connection when nobody answers", async () => {
		let closed = false;
		const url = await serve((req) => {
			req.socket.on("close", () => {
				closed = true;
			});
		});
		expect(await askRelayVersion(url, 200)).toEqual({ kind: "unanswered" });
		await vi.waitFor(() => expect(closed).toBe(true), { timeout: 500 });
	});

	it("asks without the process-wide agent, which an environment proxy would reroute", async () => {
		const url = await serve((_req, res) => res.end("{}"));
		const original = http.request;
		let seen: unknown;
		http.request = ((...args: Parameters<typeof http.request>) => {
			seen = args[1];
			return original(...args);
		}) as typeof http.request;
		syncBuiltinESMExports();
		try {
			await askRelayVersion(url, 500);
		} finally {
			http.request = original;
			syncBuiltinESMExports();
		}
		expect(seen).toMatchObject({ agent: false });
	});

	it("does not take a hang-up for silence", async () => {
		const url = await serve((req) => req.socket.destroy());
		expect(await askRelayVersion(url, 500)).toEqual({ kind: "other" });
	});

	it("does not trust an error page that carries the document", async () => {
		const url = await serve((_req, res) => {
			res.statusCode = 500;
			res.end(JSON.stringify({ software: AGX, version: "0.0.1" }));
		});
		expect(await askRelayVersion(url, 500)).toEqual({ kind: "other" });
	});

	it("says nothing about a relay that is not there", async () => {
		const url = await serve((_req, res) => res.end("{}"));
		await Promise.all(
			servers.splice(0).map(
				(server) =>
					new Promise<void>((resolve) => {
						server.closeAllConnections();
						server.close(() => resolve());
					}),
			),
		);
		expect(await askRelayVersion(url, 500)).toEqual({ kind: "other" });
	});

	it("stops reading an over-long answer", async () => {
		const url = await serve((_req, res) => {
			res.write(`{"software":"${AGX}","version":"0.0.1","pad":"`);
			const timer = setInterval(() => res.write("x".repeat(65536)), 1);
			res.on("close", () => clearInterval(timer));
		});
		const started = Date.now();
		expect(await askRelayVersion(url, 1500)).toEqual({ kind: "other" });
		expect(Date.now() - started).toBeLessThan(1000);
	});

	it("does not follow a redirect", async () => {
		let elsewhere = 0;
		const target = await serve((_req, res) => {
			elsewhere += 1;
			res.end(JSON.stringify({ software: AGX, version: "0.0.1" }));
		});
		const url = await serve((_req, res) => {
			res.statusCode = 302;
			res.setHeader("location", target);
			res.end();
		});
		expect(await askRelayVersion(url, 500)).toEqual({ kind: "other" });
		expect(elsewhere).toBe(0);
	});
});
