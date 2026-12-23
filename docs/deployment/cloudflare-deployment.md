# Cloudflare deployment guide

**Status: prepared, not deployed.** The configuration is validated locally only (issue [#52](https://github.com/ashishpadave/google-sheets-mcp/issues/52)). No Cloudflare resource has been created and no secret provisioned. Sections 1–4 are preparation. Sections 5–7 describe the deployment itself, which has its own issue and needs the owner's approval; those commands have not been run.

Deployment is manual, with the pinned Wrangler. The target is Cloudflare's native HTTPS endpoint, `https://google-sheets-crm-mcp.<account-subdomain>.workers.dev/mcp`. There is no custom domain, route, tunnel or CI/CD.

## 1. Prerequisites and account limits

- Node.js 24 and `npm ci` ([README](../../README.md#prerequisites)).
- A Cloudflare account with a `workers.dev` subdomain (dashboard, *Workers & Pages*). The subdomain becomes part of the public URL.
- Wrangler logged in to that account: `npx wrangler login`, then `npx wrangler whoami`. If the login can reach several accounts, set `CLOUDFLARE_ACCOUNT_ID` in the shell rather than in a tracked file.
- The existing synthetic Google spreadsheet, shared with the service account as Editor.

Limits as documented by Cloudflare on 2026-12-23 ([Workers](https://developers.cloudflare.com/workers/platform/limits/), [Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/)):

| Item | Workers Free | Workers Paid |
|---|---|---|
| SQLite-backed Durable Objects (used here) | Available | Available |
| CPU time per HTTP request | 10 ms | 30 s by default |
| Requests per day | 100,000 | No limit |
| Subrequests per request | 50 | 10,000 |
| Size of one variable or secret | 5 KB | 5 KB |

- **The Free plan may be too small for CPU time.** Signing the Google JWT and parsing a large worksheet (up to 5,000 contacts) both use CPU, and this has not been measured on Cloudflare. Check it in the deployed tests. Moving to a paid plan is the owner's decision.
- Cloudflare applies its Browser Integrity Check to every `workers.dev` host. Clients that send a default library `User-Agent` (Cloudflare's example is Python `urllib`) can be refused with error 1010 before the Worker runs.
- Cloudflare recommends a route or custom domain for production. `workers.dev` is the approved choice for this demonstration.
- **The rate limit is per isolate, not global.** Authenticated requests are limited to 60 per minute with a burst of 10 ([rules and limitations](../../README.md#rate-limit)). Cloudflare may serve one client from several isolates, so the effective limit can be higher. Unauthenticated requests are rejected but not limited, and count towards the daily request quota above.

## 2. Reviewed configuration

| Setting in [`wrangler.jsonc`](../../wrangler.jsonc) | Value | Reason |
|---|---|---|
| `name` | `google-sheets-crm-mcp` | Unchanged. A different name is a different Worker with an empty journal |
| `workers_dev` | `true` | The approved endpoint |
| `preview_urls` | `false` | Unchanged. One public address only |
| `keep_vars` | `true` | Keeps the variables set on the Worker when it is redeployed (section 3) |
| `durable_objects` | `WRITE_COORDINATOR` → `WriteCoordinator` | Unchanged (ADR-004) |
| `migrations` | `v1`, `new_sqlite_classes: ["WriteCoordinator"]` | Unchanged. Applied once, by the first deployment |

The object name is still the JSON array `[spreadsheet ID, worksheet name]` ([`identity.ts`](../../src/coordinator/identity.ts)). [`deployment-config.test.ts`](../../test/deployment-config.test.ts) fails if any of these values changes.

Do not use `--name`, `--env` or a named environment: each addresses a different Worker, with its own Durable Object namespace and journal.

## 3. Variables and secrets

| Name | Cloudflare type | Required | How it is set |
|---|---|---|---|
| `MCP_BEARER_TOKEN` | Secret | Yes | `npx wrangler secret put MCP_BEARER_TOKEN` |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | Secret | Yes | `npx wrangler secret put GOOGLE_SERVICE_ACCOUNT_JSON`, from the key file |
| `GOOGLE_SPREADSHEET_ID` | Text variable | Yes | `--var` on the first deployment |
| `GOOGLE_SHEET_NAME` | Text variable | Yes | `--var` on the first deployment |

All four are strings and none has a default. The accepted formats are in the [README](../../README.md#configuration).

**Fixed limits, not variables.** The architecture proposed three more variables. The owner decided to keep these values fixed ([decision](https://github.com/ashishpadave/google-sheets-mcp/issues/52#issuecomment-7988930455)). The Worker does not read the variables, so setting them has no effect:

| Proposed variable | Current behaviour |
|---|---|
| `LOG_LEVEL` | No log level. Only safe error diagnostics are logged |
| `MAX_CONTACT_ROWS` | Fixed at the approved 5,000 (`MAX_CONTACTS` in `src/sheets/worksheet-contract.ts`) |
| `GOOGLE_API_TIMEOUT_MS` | Fixed at the approved 10,000 ms (`src/sheets/sheets-api.ts`, `src/google/token-exchange.ts`) |

**Why the variables are not in `wrangler.jsonc`.** That file is tracked, and the spreadsheet ID must not be. By default Wrangler deletes variables that the file does not list. `keep_vars` stops that, so the two values are given once and later deployments keep them. Wrangler shows `--var` values as `(hidden)`, but they are visible in the Cloudflare dashboard.

**Changing either variable switches to a different write coordinator**, with an empty journal, and can hide an unresolved write. First confirm that the current journal holds no `PENDING` or `UNRESOLVED` entry (ADR-004). No tool for that check exists yet, so do not change them on a Worker that has handled writes.

**Why `secrets.required` is not used.** Wrangler can refuse to deploy when a declared secret is missing. Declaring the two secrets, however, makes `wrangler dev` ignore every other name in `.dev.vars`, including the two Google Sheets variables. The Worker fails closed instead: without a valid `MCP_BEARER_TOKEN`, `/mcp` answers `500 CONFIGURATION_ERROR` to every request.

## 4. Validate without deploying

None of these commands needs a Cloudflare account or uploads anything:

```sh
npm run types:check    # generated types match wrangler.jsonc and .dev.vars.example
npm run deploy:check   # wrangler deploy --dry-run: validates the configuration and bundles the Worker
npm run check          # types, formatting, lint, type check and tests
```

The dry run must list `env.WRITE_COORDINATOR (WriteCoordinator)`. It cannot check the account, the plan, the stored variables and secrets, or whether Cloudflare accepts the migration.

## 5. Deploy (requires approval)

Run these in Bash from an up-to-date `main`, after section 4 passes. `main` must contain the rate limiter ([#57](https://github.com/ashishpadave/google-sheets-mcp/issues/57), `src/http/rate-limit.ts`), which the owner made a mandatory prerequisite.

1. **Deploy with the two variables.** Reading them from a prompt keeps them out of the shell history. The Worker rejects all MCP requests until step 2.

   ```sh
   read -rs SPREADSHEET_ID   # paste, then press Enter
   read -r SHEET_NAME
   npx wrangler deploy \
     --var "GOOGLE_SPREADSHEET_ID:$SPREADSHEET_ID" \
     --var "GOOGLE_SHEET_NAME:$SHEET_NAME"
   unset SPREADSHEET_ID SHEET_NAME
   ```

2. **Provision the secrets.** Each command deploys a new version immediately. Use a new token, not the local one ([how to generate it](../../README.md#rotating-the-token)).

   ```sh
   npx wrangler secret put GOOGLE_SERVICE_ACCOUNT_JSON < /path/outside/the/repository/key.json
   npx wrangler secret put MCP_BEARER_TOKEN      # paste at the prompt
   npx wrangler secret list                      # names only, never values
   ```

3. **Check the endpoint.** `GET /health` must return `200`. `/mcp` must return `401` without the token and `200` for an authenticated `initialize`.

**Later deployments** run `npx wrangler deploy` without `--var`. Check in the dashboard that both variables are still present afterwards.

Never paste the variables, the secrets or unreviewed command output into an issue, PR or log.

## 6. Roll back

```sh
npx wrangler versions list
npx wrangler rollback <version-id>
```

- **Rollback does not restore data.** The journal and the spreadsheet stay as they are, so the older code must be able to read the newer journal entries.
- **Treat variables and secrets as part of the version.** Cloudflare says a version captures its bindings, and Wrangler asks for confirmation when secrets have changed since the target version. A rollback may therefore bring back an old bearer token or worksheet name. Afterwards, check both variables and confirm that any rotated token is still rejected.
- Cloudflare blocks a rollback across a Durable Object class change. The version created by the first deployment is the earliest possible target.
- If no safe version exists, fix the problem and deploy again.

## 7. Take the endpoint offline

- **To stop access and keep the journal:** disable the `workers.dev` address in the dashboard. The next `wrangler deploy` enables it again unless `workers_dev` is set to `false` first.
- **Do not delete the Worker or the `WriteCoordinator` class to roll back.** Deleting the class permanently deletes its journal, including unresolved writes. Assume the same for deleting the Worker.
