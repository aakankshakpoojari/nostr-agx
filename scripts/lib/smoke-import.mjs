/**
 * Load a package's built entry points in a fresh `node`, the way a user's
 * `import` and `require` would.
 *
 * Packing a tarball proves the files are there, not that they run. A bundle
 * can still crash the moment it is loaded ("Dynamic require of X is not
 * supported" is the one packages/cli/tsup.config.ts warns about), and nothing
 * else loads the built `dist` of the libraries under real Node. Importing an
 * entry must not open a socket or start a timer, so a child that has not
 * exited by the timeout is reported too.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const VERB = { ESM: "import", CJS: "require" };
const LOADED = "smoke-import: loaded";
// `import()` also works inside a CommonJS `-e` script, so one snippet serves
// both kinds. It prints a marker only once the load has finished, because Node
// exits 0 on a top-level await that never resolves. What `require` returns is
// not awaited: a module may export a promise. On failure, print only the
// error's first line: Node's own crash output ends in "Node.js v22...".
const LOAD =
	'(async () => { if (process.argv[1] === "ESM") await import(process.argv[2]); else require(process.argv[2]); })()' +
	`.then(() => process.stdout.write("${LOADED}"),` +
	' (e) => process.stderr.write(String(e?.message ?? e).split("\\n")[0] + "\\n", () => process.exit(1)))';

/**
 * Load the ESM and CJS entry of the package in `packageDir`, each in its own
 * child. Returns the entries that loaded and one problem line per entry that
 * did not. A package whose manifest has no `exports["."]` or `main` (a CLI
 * with only a `bin`, an n8n node package) has nothing to load; one that has
 * either but names no file to load is a problem, not a skip.
 */
export function smokeImport(packageDir, { label = packageDir, timeoutMs = 30_000 } = {}) {
	const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
	const dot = manifest.exports?.["."] ?? manifest.main;
	// A bare path (`main`) is ESM or CJS according to the package's `type`.
	const conditions = dot && typeof dot === "object" ? dot : { [manifest.type === "module" ? "import" : "require"]: dot };
	// A condition can be nested, as in {"import": {"types": ..., "default": ...}}.
	const fileOf = (target) => (typeof target === "object" ? target?.default : target);
	const entries = [["ESM", fileOf(conditions.import)], ["CJS", fileOf(conditions.require)]].filter(([, file]) => typeof file === "string");
	const result = { loaded: [], problems: [] };
	if (dot != null && entries.length === 0) {
		result.problems.push(`${label}: package.json declares exports["."] or main, but names no file to load`);
	}
	const cwd = mkdtempSync(join(tmpdir(), "smoke-import-"));
	try {
		for (const [kind, file] of entries) {
			const target = join(packageDir, file);
			const child = spawnSync(
				process.execPath,
				["-e", LOAD, kind, kind === "ESM" ? pathToFileURL(target).href : target],
				{ cwd, encoding: "utf8", timeout: timeoutMs },
			);
			if (child.status === 0 && child.stdout.includes(LOADED)) {
				result.loaded.push(`${kind} ${file}`);
				continue;
			}
			const reason =
				child.error?.code === "ETIMEDOUT"
					? `still running after ${timeoutMs / 1000}s (importing must not open a socket or start a timer)`
					: child.status === 0
						? "the process ended before the load finished"
						: child.stderr.trim().split("\n").pop() || `exited with ${child.status ?? child.signal}`;
			result.problems.push(`${label}: ${kind} ${VERB[kind]} of ${file} failed: ${reason}`);
		}
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
	return result;
}
