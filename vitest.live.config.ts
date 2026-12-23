import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Live checks against a real Google spreadsheet: the read path
// (test/live/search.live.ts), and add_contact and enhance_contact, each on
// an isolated, per-run worksheet (test/live/add-contact.live.ts,
// test/live/enhance-contact.live.ts). Run only with
// `npm run test:live`; `npm test` and `npm run check` never include them.
//
// They run in workerd with the bindings Wrangler loads from the local,
// git-ignored `.dev.vars`, and their outbound requests reach Google. Use a
// dedicated spreadsheet holding synthetic data only
// (docs/demo/search-contacts-demo.md, docs/demo/add-contact-demo.md,
// docs/demo/enhance-contact-demo.md).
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
