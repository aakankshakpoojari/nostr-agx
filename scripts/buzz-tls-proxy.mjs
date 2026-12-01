/**
 * Local TLS terminator for the AGX × Buzz demo: TLS :3443 → plain TCP :3000.
 *
 * Buzz Desktop and the browser host of `block/buzz-app` only accept `wss://` /
 * `https://` relay addresses. The relay binds plain TCP, so front it with this
 * transparent proxy (bytes pass through untouched: HTTP, NIP-11, WS upgrades).
 * Set the relay's RELAY_URL to the same `wss://` address so NIP-42 auth matches.
 *
 * Usage:
 *   node scripts/buzz-tls-proxy.mjs --cert <cert.pem> --key <key.pem>
 *   # optional: --listen-port 3443 --upstream-host 127.0.0.1 --upstream-port 3000
 *
 * Defaults read BUZZ_TLS_CERT / BUZZ_TLS_KEY then fall back to the scratch
 * demo paths under the OS temp directory (`opencode/buzz-scratch/tls/`).
 */
import { readFileSync } from "node:fs";
import { createServer as createTlsServer } from "node:tls";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

function arg(name, fallback) {
	const flag = `--${name}`;
	const index = process.argv.indexOf(flag);
	return index >= 0 ? process.argv[index + 1] : fallback;
}

const scratchTls = join(tmpdir(), "opencode/buzz-scratch/tls");
const certPath = arg("cert", process.env.BUZZ_TLS_CERT ?? join(scratchTls, "cert.pem"));
const keyPath = arg("key", process.env.BUZZ_TLS_KEY ?? join(scratchTls, "key.pem"));
const listenPort = Number(arg("listen-port", process.env.BUZZ_TLS_PORT ?? "3443"));
const upstreamHost = arg("upstream-host", process.env.BUZZ_RELAY_HOST ?? "127.0.0.1");
const upstreamPort = Number(arg("upstream-port", process.env.BUZZ_RELAY_PORT ?? "3000"));

if (!Number.isInteger(listenPort) || !Number.isInteger(upstreamPort)) {
	console.error("listen-port and upstream-port must be integers");
	process.exit(2);
}

createTlsServer({ key: readFileSync(keyPath), cert: readFileSync(certPath) }, (tlsSocket) => {
	const upstream = net.connect({ host: upstreamHost, port: upstreamPort });
	tlsSocket.pipe(upstream).pipe(tlsSocket);
	tlsSocket.on("error", () => upstream.destroy());
	upstream.on("error", () => tlsSocket.destroy());
	tlsSocket.on("close", () => upstream.destroy());
	upstream.on("close", () => tlsSocket.destroy());
}).listen(listenPort, "127.0.0.1", () =>
	console.log(`TLS :${listenPort} → ${upstreamHost}:${upstreamPort}`),
);
