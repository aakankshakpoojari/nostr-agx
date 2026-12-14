import { describe, expect, it } from "vitest";
import pkg from "../package.json";
import { AGX_NOSTR_VERSION } from "./index";

describe("AGX_NOSTR_VERSION", () => {
	it("matches the published package version", () => {
		expect(AGX_NOSTR_VERSION).toBe(pkg.version);
	});
});
