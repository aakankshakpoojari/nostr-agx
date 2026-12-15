/**
 * Tests for smoke-import.mjs, using Node's built-in runner (`node --test`).
 * Each test builds tiny fake packages in a temp directory, so nothing here
 * needs `pnpm build`.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, it } from "node:test";
import { smokeImport } from "./smoke-import.mjs";

const work = mkdtempSync(join(tmpdir(), "smoke-import-test-"));
after(() => rmSync(work, { recursive: true, force: true }));

/** Write a fake package under `work`; `files` maps a relative path to its source. */
function fakePackage(name, manifest, files) {
	const dir = join(work, name);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "package.json"), JSON.stringify({ name, ...manifest }));
	for (const [file, source] of Object.entries(files)) {
		mkdirSync(dirname(join(dir, file)), { recursive: true });
		writeFileSync(join(dir, file), source);
	}
	return dir;
}

/** The shape every library package here has: an ESM and a CJS entry. */
const BOTH = {
	type: "module",
	exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js", require: "./dist/index.cjs" } },
};

it("loads a package whose ESM and CJS entries both work", () => {
	const dir = fakePackage("good", BOTH, {
		"dist/index.js": "export const answer = 42;\n",
		"dist/index.cjs": "module.exports = { answer: 42 };\n",
	});
	assert.deepEqual(smokeImport(dir, { label: "packages/good" }).problems, []);
});

it("names the package and file when the ESM entry throws, from exports or from main", () => {
	const fromExports = fakePackage("esm-bad", BOTH, {
		"dist/index.js": 'throw new Error(\'Dynamic require of "events" is not supported\');\n',
		"dist/index.cjs": "module.exports = {};\n",
	});
	assert.deepEqual(smokeImport(fromExports, { label: "packages/esm-bad" }).problems, [
		'packages/esm-bad: ESM import of ./dist/index.js failed: Dynamic require of "events" is not supported',
	]);
	// `main` is ESM when the package says `"type": "module"`.
	const fromMain = fakePackage(
		"esm-main",
		{ type: "module", main: "./index.js" },
		{ "index.js": 'throw new Error("cannot start");\n' },
	);
	assert.deepEqual(smokeImport(fromMain, { label: "packages/esm-main" }).problems, [
		"packages/esm-main: ESM import of ./index.js failed: cannot start",
	]);
});

it("names the package and file when the CJS entry throws, from exports or from main", () => {
	const fromExports = fakePackage("cjs-bad", BOTH, {
		"dist/index.js": "export const answer = 42;\n",
		"dist/index.cjs": 'throw new Error("cannot start");\n',
	});
	assert.deepEqual(smokeImport(fromExports, { label: "packages/cjs-bad" }).problems, [
		"packages/cjs-bad: CJS require of ./dist/index.cjs failed: cannot start",
	]);
	// `main` is CJS when the package has no `"type": "module"`.
	const fromMain = fakePackage(
		"cjs-main",
		{ main: "./index.js" },
		{ "index.js": 'throw new Error("cannot start");\n' },
	);
	assert.deepEqual(smokeImport(fromMain, { label: "packages/cjs-main" }).problems, [
		"packages/cjs-main: CJS require of ./index.js failed: cannot start",
	]);
});

it("skips a package with no importable entry, and does not run its bin", () => {
	const dir = fakePackage(
		"cli-like",
		{ type: "module", bin: { agx: "./dist/agx.js" } },
		{ "dist/agx.js": 'throw new Error("this would start the CLI");\n' },
	);
	assert.deepEqual(smokeImport(dir, { label: "packages/cli-like" }), { loaded: [], problems: [] });
});

it("reports an entry that keeps the process alive instead of waiting forever", () => {
	const dir = fakePackage("lingers", BOTH, {
		"dist/index.js": "setInterval(() => {}, 1000);\n",
		"dist/index.cjs": "setInterval(() => {}, 1000);\n",
	});
	const { problems } = smokeImport(dir, { label: "packages/lingers", timeoutMs: 1000 });
	// Both entries linger, so each is reported; one line is enough to show the timeout path.
	assert.ok(problems.length > 0);
	assert.match(
		problems[0],
		/^packages\/lingers: (ESM import|CJS require) of \.\/dist\/index\.(js|cjs) failed: still running after 1s \(importing must not open a socket or start a timer\)$/,
	);
});

it("follows a nested condition to its default file", () => {
	const dir = fakePackage(
		"nested",
		{
			type: "module",
			exports: {
				".": {
					import: { types: "./dist/index.d.ts", default: "./dist/index.js" },
					require: { types: "./dist/index.d.cts", default: "./dist/index.cjs" },
				},
			},
		},
		{
			"dist/index.js": "export const answer = 42;\n",
			"dist/index.cjs": "module.exports = { answer: 42 };\n",
		},
	);
	assert.deepEqual(smokeImport(dir, { label: "packages/nested" }), {
		loaded: ["ESM ./dist/index.js", "CJS ./dist/index.cjs"],
		problems: [],
	});
});

it("reports a declared entry that names no file to load, instead of passing", () => {
	const manifests = {
		"types-only": { exports: { ".": { types: "./dist/index.d.ts" } } },
		"no-default": { exports: { ".": { import: { node: "./dist/index.js" } } } },
	};
	for (const [name, manifest] of Object.entries(manifests)) {
		const dir = fakePackage(name, manifest, {});
		assert.deepEqual(smokeImport(dir, { label: `packages/${name}` }), {
			loaded: [],
			problems: [`packages/${name}: package.json declares exports["."] or main, but names no file to load`],
		});
	}
});

it("reports a load that never finishes, even when the process exits cleanly", () => {
	// Node exits 0 for both: a top-level await nothing will resolve, and an exit during the load.
	const dir = fakePackage("unfinished", BOTH, {
		"dist/index.js": "await new Promise(() => {});\n",
		"dist/index.cjs": "process.exit(0);\n",
	});
	assert.deepEqual(smokeImport(dir, { label: "packages/unfinished" }), {
		loaded: [],
		problems: [
			"packages/unfinished: ESM import of ./dist/index.js failed: the process ended before the load finished",
			"packages/unfinished: CJS require of ./dist/index.cjs failed: the process ended before the load finished",
		],
	});
});

it("counts a CJS entry as loaded once require returns, even if it exports a pending promise", () => {
	const dir = fakePackage(
		"exports-promise",
		{ exports: { ".": { require: "./index.cjs" } } },
		{ "index.cjs": "module.exports = new Promise(() => {});\n" },
	);
	assert.deepEqual(smokeImport(dir, { label: "packages/exports-promise" }), {
		loaded: ["CJS ./index.cjs"],
		problems: [],
	});
});
