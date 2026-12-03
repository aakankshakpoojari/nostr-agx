import { defineConfig } from "tsup";

export default defineConfig({
	entry: ["src/index.ts"],
	format: ["esm", "cjs"],
	target: "es2022",
	platform: "node",
	outDir: "dist",
	dts: true,
	sourcemap: true,
	clean: true,
	treeshake: true,
	// The host's signer stays a type-only dependency; `ws` is a real runtime
	// dependency of the CLI bundle and must not be inlined.
	external: ["@nostr-agx/nostr", "ws"],
});
