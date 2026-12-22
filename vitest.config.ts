import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { createTokenEndpointMock } from "./test/integration/token-endpoint.node.ts";

// Tests run inside the Workers runtime (workerd via Miniflare), configured
// from wrangler.jsonc, so they exercise the same runtime as `wrangler dev`.
// No Cloudflare account, credentials or network access is required.
const tokenEndpoint = createTokenEndpointMock();

export default defineConfig({
  test: {
    projects: [
      {
        plugins: [
          cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" } }),
        ],
        test: {
          name: "worker",
          include: ["test/**/*.test.ts"],
          exclude: ["test/integration/**"],
        },
      },
      {
        // Google authentication across separate Worker requests. A test-only
        // entry replaces src/index.ts, and every outbound fetch goes to a
        // local token-endpoint mock running in Node.js, never the network.
        plugins: [
          cloudflareTest({
            main: "./test/integration/token-worker.ts",
            wrangler: { configPath: "./wrangler.jsonc" },
            miniflare: {
              bindings: tokenEndpoint.bindings,
              outboundService: tokenEndpoint.handle,
            },
          }),
        ],
        test: {
          name: "auth-integration",
          include: ["test/integration/**/*.test.ts"],
        },
      },
    ],
  },
});
