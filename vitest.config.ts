import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

/**
 * The in-workerd layer: the real vendored wasm, instantiated the way the host
 * does it, and the JSPI runtime capabilities it rests on. `wrangler.test.jsonc`
 * supplies the `CompiledWasm` and `Data` rules.
 */
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.test.jsonc" },
    }),
  ],
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 120_000,
  },
});
