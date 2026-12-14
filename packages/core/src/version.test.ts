import { describe, expect, it } from "vitest";
import pkg from "../package.json";
import { AGX_CORE_VERSION } from "./index";

describe("AGX_CORE_VERSION", () => {
	it("matches the published package version", () => {
		expect(AGX_CORE_VERSION).toBe(pkg.version);
	});
});
