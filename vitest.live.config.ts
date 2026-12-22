import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Live read-path check against a real Google spreadsheet. Run only with
// `npm run test:live`; `npm test` and `npm run check` never include it.
//
// It runs in workerd with the bindings Wrangler loads from the local,
// git-ignored `.dev.vars`, and its outbound requests reach Google. Use a
// dedicated spreadsheet holding synthetic data only
// (docs/demo/search-contacts-demo.md).
export default defineConfig({
  test: {
    projects: [
      {
        plugins: [
          cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" } }),
        ],
        test: {
          name: "live",
          include: ["test/live/**/*.live.ts"],
          // Several sequential Google round trips per test.
          testTimeout: 30_000,
        },
      },
    ],
  },
});
