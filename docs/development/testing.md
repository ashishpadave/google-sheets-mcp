# Testing

Routine checks need no credentials and never reach Google or Cloudflare. The live tests are separate, are started by hand and write to a real spreadsheet. For setup, see [local development](local-development.md).

## Commands

```sh
npm test            # Vitest, running inside workerd
npm run typecheck   # strict TypeScript: Worker code, tests and tooling
npm run lint        # Biome lint (recommended rules)
npm run format      # apply Biome formatting; format:check only verifies
npm run check       # generated types up to date + format:check + lint + typecheck + tests
npm run deploy:check  # bundle and validate the deployment configuration (dry run); uploads nothing
npm run test:live   # live Google Sheets checks (search, add, enhance); need .dev.vars (not part of check)
```

| | Routine checks | Live tests |
|---|---|---|
| Command | `npm test`, `npm run check` | `npm run test:live` |
| Credentials | None | A valid `.dev.vars` |
| Google Sheets | In-memory fake | Real calls, including writes |
| When | During development and before review | Only on purpose, against a synthetic spreadsheet |

The repository has no automated CI workflow, so run the checks yourself.

## Test projects

[`vitest.config.ts`](../../vitest.config.ts) defines three projects. Run one with `npx vitest run --project <name>`.

| Project | Runs in | Covers |
|---|---|---|
| `worker` | `workerd` | Everything in `test/**/*.test.ts` except `test/integration/` |
| `auth-integration` | `workerd`, with a test-only Worker entry | Google authentication shared by concurrent requests |
| `operator-tool` | Node.js | The local operator tool, `test/admin/` |

Except in the `operator-tool` project, tests run inside the Workers runtime through [`@cloudflare/vitest-plugin`](https://developers.cloudflare.com/workers/testing/vitest-integration/), configured from `wrangler.jsonc`. They call the Worker's own `fetch` handler, and the MCP tests drive it with the official MCP client on both protocol paths. They need no credentials or network access. Wrangler loads a local `.dev.vars` even into tests, so [`vitest.config.ts`](../../vitest.config.ts) blanks the Google configuration, binds a synthetic bearer token and answers every outbound `fetch` with an error. Local credentials therefore never reach the ordinary suite.

## What the suites cover

### HTTP boundary and MCP tools

- Endpoint authentication tests ([`test/http-authentication.test.ts`](../../test/http-authentication.test.ts)) cover missing, malformed and incorrect credentials for every tool and HTTP method, with no Google or coordinator call; a missing or invalid configured token; discovery and invocation of all three tools with the correct token on both protocol eras; the constant-time comparison; and that no token reaches a response or a log line.
- Rate-limit tests ([`test/http-rate-limit.test.ts`](../../test/http-rate-limit.test.ts)) cover the burst, refill and per-token accounting, `429` with `Retry-After`, the order of authentication and limit, and that `/health` is not limited. Batch tests ([`test/http-batch.test.ts`](../../test/http-batch.test.ts)) cover the refusal of JSON-RPC batches for every tool.
- Transport, routing and configuration tests ([`test/mcp.test.ts`](../../test/mcp.test.ts), [`test/worker.test.ts`](../../test/worker.test.ts), [`test/config.test.ts`](../../test/config.test.ts)) cover both protocol eras, the `405`, `413` and `415` answers, `/health`, unknown paths, and configuration validation. [`test/deployment-config.test.ts`](../../test/deployment-config.test.ts) guards the coordinator's identity and migration history in `wrangler.jsonc`, and [`test/demo/`](../../test/demo/) checks the synthetic seed file.
- `search_contacts` tests cover the application service ([`test/application/`](../../test/application/)): each field, case, trimming, notes exclusion, limits, input validation, and propagation of repository errors. They also cover the MCP tool ([`test/mcp/`](../../test/mcp/)): discovery and invocation on both protocol eras, invalid input, empty results and safe error mapping. One set runs the tool over the real Sheets adapter and an in-memory Sheets API, to confirm it only reads.
- `add_contact` MCP tests ([`test/mcp/add-contact-tool.test.ts`](../../test/mcp/add-contact-tool.test.ts)) cover discovery and invocation on both protocol eras, every invalid-input class (including unknown and server-managed fields), creation, idempotent replay, duplicate candidates and previews, and the mapping of `IDEMPOTENCY_CONFLICT`, `WRITE_UNRESOLVED`, upstream, configuration and internal failures. They run the real coordinator logic over an in-memory journal and sheet, once over the Sheets adapter (one append, search still on its read path), and once against the real Durable Object to show the add reaches it. They also check that no contact value, token or error message reaches a result or a log line.
- `enhance_contact` MCP tests ([`test/mcp/enhance-contact-tool.test.ts`](../../test/mcp/enhance-contact-tool.test.ts)) cover discovery and invocation on both protocol eras, rejection of a missing or false `confirm` and every other invalid-input class before the writer is called, the updated contact and changed fields, duplicate emails, and the mapping of stale, missing, no-op, fill/replace, unresolved, upstream, configuration and internal failures. They also check that the Worker-side repository is never used, that the request reaches the real Durable Object, and that no contact value reaches an error or a log line.

### Contact domain and journal model

- Contact domain tests ([`test/domain/`](../../test/domain/)) cover each schema, field boundary, business invariant and normalization rule. Expected contact IDs and record versions are fixed values computed independently with Node.js `crypto`, so a change to the namespace or the serialization fails the tests.
- Write journal tests ([`test/domain/journal.*.test.ts`](../../test/domain/)) cover valid and invalid add and enhancement entries, hash, timestamp and attempt-count validation, observations, every resolution-record field, and every pair of statuses (permitted and prohibited, with and without a resolution).

### Google authentication and Sheets adapter

- Google authentication tests generate a throwaway RSA key with Web Crypto on each run and answer token requests with a mock `fetch`. They verify the JWT's signature, check that no secret reaches an error, and fail if anything is written to the console.
- The `auth-integration` project sends concurrent requests to a test-only Worker entry ([`test/integration/token-worker.ts`](../../test/integration/token-worker.ts)) in the same workerd isolate. Its global `fetch` reaches a Node.js mock of Google's token endpoint (Miniflare's outbound service), which verifies the assertion. The test checks that concurrent requests share one exchange, that a failure is not cached, and that later requests reuse the token. `wrangler.jsonc` still points at `src/index.ts`.
- Sheets repository tests ([`test/sheets/`](../../test/sheets/)) run the adapter against an in-memory fake of the four Sheets API calls ([`test/helpers/sheets.ts`](../../test/helpers/sheets.ts)) and against scripted `fetch` responses. They cover the header contract, row mapping, blank and malformed rows, duplicate IDs, the 5,000-contact boundary, request URLs, A1 ranges, authorization headers, RAW payloads, timeouts, read retries and `Retry-After`, and that writes are sent once. They also check that a failed contract check or malformed data sends no write, and that no token or contact value reaches an error.

### Write coordinator and reliability

- Write coordinator tests ([`test/application/write-coordinator.test.ts`](../../test/application/write-coordinator.test.ts), [`test/coordinator/`](../../test/coordinator/)) use an in-memory journal and a scripted repository ([`test/helpers/coordinator.ts`](../../test/helpers/coordinator.ts)). They cover the queue, durable `PENDING` before dispatch, the attempt count, definite and ambiguous outcomes, reconciliation of interrupted entries to each status, absence giving `UNRESOLVED`, a failed reconciliation read staying `PENDING`, delayed writes, blocking across restarts, the retention policy (eligibility, the 30-day boundary, the batch limit, no pruning while blocked), and journal content. Failure-injection tests ([`test/helpers/interruption.ts`](../../test/helpers/interruption.ts)) stop a running coordinator after `PENDING` is durable, at the dispatch boundary, and after dispatch with and without the append landing. They then check that a reactivated coordinator recovers before any new write, never resends the append, and stays blocked across a further reactivation when evidence is insufficient. They run on the in-memory journal and, with the object aborted, on real Durable Object storage. The Durable Object tests also cover identity, round-trips, an unreadable entry, serialization, and the journal and block surviving `evictDurableObject`.
- Reliability tests ([`test/reliability/`](../../test/reliability/)) build the coordinator the way the Durable Object does: the journal in real object storage and the real Sheets adapter. They inject faults into the in-memory Sheets API's HTTP answers. They cover concurrent same-key, conflicting-key and same-email adds (one append each), duplicate previews without mutation, canonical rows, RAW literals, the journal at the dispatch boundary, a 403, timeouts, lost responses and 5xx before and after the row lands, failed reconciliation reads, an object aborted mid-append, and `search_contacts` while writes are blocked. See the [add_contact demo](../demo/add-contact-demo.md#1-automated-reliability-tests).
- Enhancement workflow tests ([`test/application/enhance-coordinator.test.ts`](../../test/application/enhance-coordinator.test.ts), and [`test/reliability/enhance-contact-reliability.test.ts`](../../test/reliability/enhance-contact-reliability.test.ts) over real Durable Object storage and the Sheets adapter) cover stale previews, fill and replace rules, duplicate emails, serialization with adds, the dispatch boundary, definite and ambiguous outcomes, interruption and the write block. See the [enhance_contact demo](../demo/enhance-contact-demo.md#1-automated-reliability-tests).

### Journal administration

- Journal administration tests ([`test/application/journal-administration.test.ts`](../../test/application/journal-administration.test.ts), [`test/coordinator/journal-admin.test.ts`](../../test/coordinator/journal-admin.test.ts)) cover signed-request checks, replay, operator enrolment, `list` and `inspect`, and that neither changes the journal or the sheet or shows a contact value. The operator tool's own tests ([`test/admin/`](../../test/admin/)) run in Node.js.

## Live Google Sheets tests

`npm run test:live` ([`vitest.live.config.ts`](../../vitest.live.config.ts), [`test/live/`](../../test/live/)) runs against a real, dedicated synthetic spreadsheet, with the credentials in `.dev.vars`. `npm test` and `npm run check` never run it. Never point it at a spreadsheet holding real people's details.

**Prerequisites**

- The synthetic spreadsheet and local configuration from the [search demo](../demo/search-contacts-demo.md#1-set-up-the-synthetic-spreadsheet).
- The service account as **Editor** of that spreadsheet for the add and enhance checks. **Viewer** is enough for the search check alone.

| File | Checks | Side effects |
|---|---|---|
| `search.live.ts` | The read path ([search demo](../demo/search-contacts-demo.md#3-live-google-sheets-check)) | None; it only reads |
| `add-contact.live.ts` | Adds, retries and conflicts, with two append failures simulated by the test ([add_contact demo](../demo/add-contact-demo.md#2-live-google-sheets-check)) | Creates a worksheet tab, writes to it, then deletes that tab |
| `enhance-contact.live.ts` | Fills, replacements, stale previews and rejected requests, without injecting failures ([enhance_contact demo](../demo/enhance-contact-demo.md#2-live-google-sheets-check)) | As for add |

To run one file: `npm run test:live -- test/live/search.live.ts`.

**Isolation.** The add and enhance checks each work on a tab created for the run, which gives them their own coordinator and journal in local storage. They never write to the seed worksheet, and they use neither deployed Worker. If cleanup fails, a `LiveAdd …` or `LiveEnhance …` tab is left behind: delete that tab by hand. Repeated runs can reach Google's per-minute read quota (`429`); wait a minute and run again.

## Formatting and linting

[Biome](https://biomejs.dev/) formats and lints TypeScript and JSON ([`biome.json`](../../biome.json)). It uses Biome's recommended rules, with one exception: `useLiteralKeys` is off, because it conflicts with TypeScript's `noPropertyAccessFromIndexSignature`. An override restricts imports in `src/domain/` to `zod`, `uuid`, the module's own folder and the contact domain's index (`../contacts`, which the journal reuses for IDs, timestamps and text checks), and another keeps `src/application/` from importing `google/`, `sheets/`, `mcp/` or `http/` code. Markdown, the generated types file and `spikes/` are excluded.

## Type checks and generated types

- **Worker code cannot use Node.js-only APIs.** `tsconfig.json` checks `src/` against the generated `workerd` runtime types only, so `node:*` modules, `process` and `Buffer` fail to compile. The `nodejs_compat` flag is not enabled. Note that recent `workerd` releases expose some `node:*` modules even without it, so the type check is the guard. Tests and `vitest.config.ts` have their own configs ([`test/tsconfig.json`](../../test/tsconfig.json), [`tsconfig.node.json`](../../tsconfig.node.json)).
- [`worker-configuration.d.ts`](../../worker-configuration.d.ts) is generated. After changing `wrangler.jsonc`, run `npm run types` and commit the result. `npm run check` fails if the file is out of date or if a known setting has the wrong type; an unknown setting only gives a warning. Both scripts use `--strict-vars false`, which records the type of a variable instead of its value. Without it, every change to the operator list would change this file and copy public keys into it. Both scripts take the variable names from the tracked `.dev.vars.example` and never read your local `.dev.vars`, so the result is the same on every machine. When you add a configuration variable, add it to `.dev.vars.example` as well.

## What the tests do and do not prove

**Automated tests show**, in local `workerd` with synthetic data and a fake Google API, that the validation, tool contracts, write ordering, journal rules, reconciliation and blocking behave as documented, including under injected faults, object abort and eviction.

**They do not prove:**

- How Google Sheets really behaves. The live tests check part of this when someone runs them. Ambiguous enhancements have never been tested against Google.
- Behaviour on Cloudflare: several isolates, production eviction or redeployment. See the separate, manual [tool verification](../deployment/tool-verification.md) and [journal persistence results](../deployment/journal-persistence-verification.md), which say what was observed and what is inferred.
- Safety against edits made directly in the spreadsheet, or any transactional guarantee.
- That a user really confirmed a change. The server only sees `confirm: true`.
- Recovery of a blocked journal. Operator `resolve` and `export` are not implemented.
