/**
 * What `agx --version` prints. Kept in step with `package.json` by
 * `version.test.ts`; bump both together.
 */
export const AGX_CLI_VERSION = "0.8.0";

/**
 * Whether release `a` is older than release `b`, by their three numbers only: a
 * prerelease or build suffix counts as the release itself.
 */
export function isOlderRelease(a: string, b: string): boolean {
	const numbers = (version: string) => version.split(/[-+]/)[0].split(".").map(Number);
	const [left, right] = [numbers(a), numbers(b)];
	const differs = left.findIndex((part, i) => part !== right[i]);
	return differs !== -1 && left[differs] < right[differs];
}
