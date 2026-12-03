/** Shared env config for the checked-in multi-agent room demo handlers.
 *
 * `scripts/room-multi-demo.ts` creates fresh identities per run, so the
 * handlers read the peers they need from the environment instead of
 * hard-coding npubs. See README.md in this directory for the CLI usage.
 */
export function demoEnv(...names) {
	const values = Object.fromEntries(names.map((name) => [name, process.env[name]]));
	const missing = names.filter((name) => !values[name]);
	if (missing.length > 0) {
		throw new Error(`missing demo env vars: ${missing.join(", ")}`);
	}
	return values;
}
