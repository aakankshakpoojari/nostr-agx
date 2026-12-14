import { request } from "node:http";
import { AGX_CLI_VERSION, AGX_SOFTWARE_URL, readReleaseVersion } from "./version.js";

/** The media type a client asks for to learn what a relay is (NIP-11). */
export const NIP11_MEDIA_TYPE = "application/nostr+json";

/** What an agx relay says about itself. */
export function relayInformation(): { software: string; version: string } {
	return { software: AGX_SOFTWARE_URL, version: AGX_CLI_VERSION };
}

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * The plain HTTP address of a relay that runs on this machine, or null for any
 * other: a relay somewhere else is not asked, and neither is a `wss://` one, whose
 * certificate a local relay usually signs itself. The relay's own path and query are
 * kept, as NIP-11 asks for the document at the relay's own address; the fragment is
 * not.
 */
export function localRelayHttpUrl(relay: string): string | null {
	let url: URL;
	try {
		url = new URL(relay);
	} catch {
		return null;
	}
	if (url.protocol !== "ws:" || !LOCAL_HOSTS.has(url.hostname) || url.username || url.password) {
		return null;
	}
	url.protocol = "http:";
	url.hash = "";
	return url.toString();
}

/**
 * What came back from asking a relay what it is:
 * - `unanswered`: nothing at all in time, which is how an agx relay from before this
 *   answer existed treats a plain request;
 * - `agx`: it says it is agx; `version` is set only when it reads as a release number;
 * - `other`: anything else, so nothing can be said about it.
 */
export type RelayAnswer =
	| { kind: "unanswered" }
	| { kind: "agx"; version: string | undefined }
	| { kind: "other" };

/** More than this is not a relay information document. */
const MAX_ANSWER_BYTES = 16 * 1024;

function classify(text: string): RelayAnswer {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return { kind: "other" };
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		return { kind: "other" };
	}
	const { software, version } = parsed as { software?: unknown; version?: unknown };
	return software === AGX_SOFTWARE_URL
		? { kind: "agx", version: readReleaseVersion(version) }
		: { kind: "other" };
}

/**
 * Ask the relay at `url` what it is. Never rejects, reads at most 16 KB, and follows
 * no redirect. Uses `node:http` rather than `fetch`, which `agx doctor --local`'s
 * tests watch to be sure the hosted index is never contacted. `agent: false` keeps
 * the question off the process-wide agent, which `NODE_USE_ENV_PROXY=1` with
 * `HTTP_PROXY` set would send to the proxy instead of this machine's relay.
 */
export function askRelayVersion(url: string, timeoutMs = 2000): Promise<RelayAnswer> {
	return new Promise((resolve) => {
		let settled = false;
		let answered = false;
		const finish = (answer: RelayAnswer): void => {
			if (!settled) {
				settled = true;
				clearTimeout(timer);
				req.destroy();
				resolve(answer);
			}
		};
		const options = { method: "GET", agent: false, headers: { accept: NIP11_MEDIA_TYPE } };
		const req = request(url, options, (res) => {
			answered = true;
			if (res.statusCode !== 200) {
				finish({ kind: "other" });
				return;
			}
			const chunks: Buffer[] = [];
			let bytes = 0;
			res.on("data", (chunk: Buffer) => {
				bytes += chunk.length;
				if (bytes > MAX_ANSWER_BYTES) {
					finish({ kind: "other" });
					return;
				}
				chunks.push(chunk);
			});
			res.on("end", () => finish(classify(Buffer.concat(chunks).toString("utf8"))));
			res.on("error", () => finish({ kind: "other" }));
		});
		const timer = setTimeout(
			() => finish({ kind: answered ? "other" : "unanswered" }),
			timeoutMs,
		);
		req.on("error", () => finish({ kind: "other" }));
		req.end();
	});
}
