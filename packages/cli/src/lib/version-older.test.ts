import { describe, expect, it } from "vitest";
import { isOlderRelease } from "./version";

describe("isOlderRelease", () => {
	// Fixed pairs, so the cases do not move when this package's own version does.
	it.each([
		["0.7.0", "0.7.1", true],
		["0.9.0", "0.10.0", true],
		["0.99.9", "1.0.0", true],
		["0.7.0+build.5", "0.7.1", true],
		["0.7.1", "0.7.1", false],
		["0.7.1", "0.7.0", false],
		["0.10.0", "0.9.0", false],
		["0.7.1-rc.1", "0.7.1", false],
	])("%s older than %s: %s", (a, b, older) => {
		expect(isOlderRelease(a, b)).toBe(older);
	});
});
