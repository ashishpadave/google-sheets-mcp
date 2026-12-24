import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { createTestOperator } from "./test/helpers/operator.node.ts";
import { createTokenEndpointMock } from "./test/integration/token-endpoint.node.ts";

// Tests run inside the Workers runtime (workerd via Miniflare), configured
// from wrangler.jsonc, so they exercise the same runtime as `wrangler dev`.
// No Cloudflare account, credentials or network access is required.
//
// Wrangler always loads a local `.dev.vars` next to wrangler.jsonc, so these
// projects override every configuration binding and answer every outbound
// `fetch` themselves. The ordinary suite therefore never sees local
// credentials and never reaches the network, even when `.dev.vars` holds
// real ones. Live checks use vitest.live.config.ts instead.
const tokenEndpoint = createTokenEndpointMock();

/** An operator key made for this run, enrolled in the unit-test Worker. */
const operator = await createTestOperator();

/**
 * Blank Google configuration, which `getConfig` reports as missing, and a
 * synthetic bearer token, so that tests can pass endpoint authentication.
 */
const UNIT_TEST_CONFIGURATION = {
  GOOGLE_SERVICE_ACCOUNT_JSON: "",
  GOOGLE_SPREADSHEET_ID: "",
  GOOGLE_SHEET_NAME: "",
  MCP_BEARER_TOKEN: "unit-test-mcp-bearer-token-0123456789",
  JOURNAL_OPERATORS: [
    { operator_id: operator.operatorId, public_key: operator.publicKey },
  ],
};

/** Refuses any outbound request a unit test makes by mistake. */
function refuseNetwork(request: Request): Response {
  return new Response(
    `Network access is not allowed in unit tests: ${new URL(request.url).origin}`,
    { status: 599 },
  );
}

export default defineConfig({
  test: {
    projects: [
      {
        plugins: [
          cloudflareTest({
            wrangler: { configPath: "./wrangler.jsonc" },
            miniflare: {
              bindings: UNIT_TEST_CONFIGURATION,
              outboundService: refuseNetwork,
            },
          }),
        ],
        test: {
          name: "worker",
          provide: { operator },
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
      {
        // The local operator tool, which runs in Node.js, not in a Worker.
        test: {
          name: "operator-tool",
          environment: "node",
          // On Windows, a terminal opened at "d:" instead of "D:" makes the
          // default pool load Vitest twice, and no test file loads ("failed to
          // find the runner"). This pool resolves both to one copy.
          pool: "vmThreads",
          include: ["test/admin/**/*.test.node.ts"],
        },
      },
    ],
  },
});
