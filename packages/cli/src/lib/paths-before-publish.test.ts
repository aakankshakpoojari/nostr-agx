import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sandbox } from "../test/helpers.js";
import { writePrivateText } from "./paths.js";

// `beforePublish` is the config lock's last check before config.json changes. It
// must run once, after the temp file is flushed and before the file is put in
// place, whichever way it is put there: renamed over what is there (the default)
// or linked in when nothing is there (`exclusive`). If it throws, nothing is
// published and no temp file is left.

/** The order of the calls that matter here: flush, publish (rename or link), and the hook itself. */
const calls = vi.hoisted(() => [] as string[]);

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return {
		...actual,
		fsyncSync: (...args: Parameters<typeof actual.fsyncSync>) => {
			calls.push("fsyncSync");
			return actual.fsyncSync(...args);
		},
		renameSync: (...args: Parameters<typeof actual.renameSync>) => {
			calls.push("renameSync");
			return actual.renameSync(...args);
		},
		linkSync: (...args: Parameters<typeof actual.linkSync>) => {
			calls.push("linkSync");
			return actual.linkSync(...args);
		},
	};
});

const actualFs = await vi.importActual<typeof import("node:fs")>("node:fs");

let box: ReturnType<typeof sandbox>;
let target: string;
const folder = () => readdirSync(dirname(target)).sort();
const temps = () => folder().filter((name) => name.endsWith(".tmp"));

beforeEach(() => {
	box = sandbox();
	target = join(box.home, "profiles", "p", "config.json");
	calls.length = 0;
});

afterEach(() => {
	box.restore();
});

describe("beforePublish on the hard-link path (exclusive)", () => {
	it("runs once, after the flush and before the link, while nothing is at the target yet", () => {
		const seen: { targetExists: boolean; temp: string[] }[] = [];
		writePrivateText(target, "new\n", {
			exclusive: true,
			beforePublish: () => {
				calls.push("beforePublish");
				seen.push({
					targetExists: existsSync(target),
					temp: temps().map((name) => actualFs.readFileSync(join(dirname(target), name), "utf8")),
				});
			},
		});
		expect(calls).toEqual(["fsyncSync", "beforePublish", "linkSync"]);
		expect(seen).toEqual([{ targetExists: false, temp: ["new\n"] }]);
		expect(readFileSync(target, "utf8")).toBe("new\n");
	});

	it("publishes nothing and leaves no temp file when it throws", () => {
		const refused = new Error("lock taken");
		expect(() =>
			writePrivateText(target, "new\n", {
				exclusive: true,
				beforePublish: () => {
					throw refused;
				},
			}),
		).toThrow(refused);
		expect(calls).not.toContain("linkSync");
		expect(existsSync(target)).toBe(false);
		expect(temps()).toEqual([]);
	});
});

describe("beforePublish on the rename path (default)", () => {
	it("runs once, after the flush and before the rename, while the old content is still in place", () => {
		writePrivateText(target, "old\n");
		calls.length = 0;
		const seen: { target: string; temp: string[] }[] = [];
		writePrivateText(target, "new\n", {
			beforePublish: () => {
				calls.push("beforePublish");
				seen.push({
					target: actualFs.readFileSync(target, "utf8"),
					temp: temps().map((name) => actualFs.readFileSync(join(dirname(target), name), "utf8")),
				});
			},
		});
		expect(calls).toEqual(["fsyncSync", "beforePublish", "renameSync"]);
		expect(seen).toEqual([{ target: "old\n", temp: ["new\n"] }]);
		expect(readFileSync(target, "utf8")).toBe("new\n");
	});

	it("leaves the old content and no temp file when it throws", () => {
		writePrivateText(target, "old\n");
		calls.length = 0;
		const refused = new Error("lock taken");
		expect(() =>
			writePrivateText(target, "new\n", {
				beforePublish: () => {
					throw refused;
				},
			}),
		).toThrow(refused);
		expect(calls).not.toContain("renameSync");
		expect(readFileSync(target, "utf8")).toBe("old\n");
		expect(temps()).toEqual([]);
	});
});
