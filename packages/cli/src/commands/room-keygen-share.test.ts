import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agx, sandbox } from "../test/helpers.js";

// `agx room share` delivers a room key to the members you name, inside a NIP-59
// gift wrap over the encrypted 1:1 transport. So the advice "never put the key
// in an agx message" (room-keygen.test.ts) has exactly one exception, and
// `agx room keygen` and the `agx room` help say which one. The advice stays on
// stderr: stdout and --json are untouched.

const SHARE_ADVICE =
	"The exception is `agx room share`, which seals the key to the members you name.";

let box: ReturnType<typeof sandbox>;
beforeEach(() => {
	box = sandbox();
});
afterEach(() => box.restore());

/** Help text wraps at the terminal width; compare it as one line. */
function oneLine(text: string): string {
	return text.replace(/\s+/g, " ");
}

describe("agx room keygen, the room share exception", () => {
	it("names `agx room share` on stderr, once, and keeps stdout free of it", async () => {
		const run = await agx("room", "keygen");
		expect(run.code, run.stderr).toBe(0);

		const key = (JSON.parse(run.stdout.split("\n")[0] ?? "") as { roomKey: string }).roomKey;
		expect(key).toMatch(/^[0-9a-f]{64}$/);

		expect(run.stderr).toContain(SHARE_ADVICE);
		expect(run.stderr.match(/agx room share/g)).toHaveLength(1);
		expect(run.stdout).not.toContain("agx room share");
		expect(run.stderr).not.toContain(key);
	});

	it("names `agx room share` in the help text of `agx room` and `agx room keygen`", async () => {
		const room = await agx("room", "--help");
		expect(oneLine(room.stdout)).toContain(SHARE_ADVICE);

		const keygen = await agx("room", "keygen", "--help");
		expect(oneLine(keygen.stdout)).toContain("the exception is `agx room share`");
	});
});
