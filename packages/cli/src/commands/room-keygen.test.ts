import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agx, sandbox } from "../test/helpers.js";

// `agx room keygen` makes the key that seals a Buzz room. The key must travel
// out-of-band: inside an agx message its safety falls back to the NIP-44 key
// exchange, and anyone who archived that gift wrap could open it later. The
// command says so on stderr, so the key on stdout stays exactly as it was.

const ADVICE =
	"Never put this key in an agx message, task input or room post. Share it through a secret store, an environment variable or another out-of-band channel.";

let box: ReturnType<typeof sandbox>;
beforeEach(() => {
	box = sandbox();
});
afterEach(() => box.restore());

/** Help text wraps at the terminal width; compare it as one line. */
function oneLine(text: string): string {
	return text.replace(/\s+/g, " ");
}

describe("agx room keygen", () => {
	it("tells the person at the terminal, on stderr, to share the key out-of-band", async () => {
		const run = await agx("room", "keygen");
		expect(run.code, run.stderr).toBe(0);

		const key = (JSON.parse(run.stdout.split("\n")[0] ?? "") as { roomKey: string }).roomKey;
		expect(key).toMatch(/^[0-9a-f]{64}$/);

		// One advice line, on stderr: stdout keeps what a script may capture.
		expect(run.stderr).toContain(ADVICE);
		expect(run.stderr.match(/Never put this key/g)).toHaveLength(1);
		expect(run.stdout).not.toContain("Never put this key");

		// The advice adds no new copy of the key (issue #149 is about the copies
		// stdout already has).
		expect(run.stderr).not.toContain(key);
	});

	it("leaves --json output exactly as it was: one JSON line on stdout, nothing on stderr", async () => {
		const run = await agx("--json", "room", "keygen");
		expect(run.code, run.stderr).toBe(0);
		expect(run.stdout).toMatch(/^\{"roomKey":"[0-9a-f]{64}"\}\n$/);
		expect(run.stderr).toBe("");
	});

	it("repeats the advice in the help text of `agx room` and `agx room keygen`", async () => {
		const room = await agx("room", "--help");
		expect(oneLine(room.stdout)).toContain(
			"Never put it in an agx message, task input or room post.",
		);

		const keygen = await agx("room", "keygen", "--help");
		expect(oneLine(keygen.stdout)).toContain(
			"never in an agx message, task input or room post",
		);
	});
});
