/**
 * What `agx --version` prints. Kept in step with `package.json` by
 * `version.test.ts`; bump both together.
 */
export const AGX_CLI_VERSION = "0.10.0";

/** Where this software lives: what an agx relay gives as its `software` (NIP-11). */
export const AGX_SOFTWARE_URL = "https://github.com/ellavox-ai/nostr-agx";

const RELEASE_VERSION = /^\d{1,9}\.\d{1,9}\.\d{1,9}([-+][0-9A-Za-z.+-]{1,64})?$/;

/**
 * The version, when it looks like a release number; anything else, from a file or
 * a process that is not this one, is ignored so that it is never printed.
 */
export function readReleaseVersion(value: unknown): string | undefined {
	return typeof value === "string" && RELEASE_VERSION.test(value) ? value : undefined;
}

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
