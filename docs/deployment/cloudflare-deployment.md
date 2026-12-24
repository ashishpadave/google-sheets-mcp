# Cloudflare deployment guide

**Status: deployed on 2026-12-23** (issue [#53](https://github.com/ashishpadave/google-sheets-mcp/issues/53)), from `main` at `5ea2d8b`. This is a demonstration with synthetic contacts, not a production service.

| | |
|---|---|
| MCP endpoint | `https://google-sheets-crm-mcp.ashishpadave.workers.dev/mcp` (bearer token required) |
| Health check | `https://google-sheets-crm-mcp.ashishpadave.workers.dev/health` |
| Worksheet | `Deployed`, a dedicated tab of the synthetic spreadsheet |
| Durable Object | `WRITE_COORDINATOR` → `WriteCoordinator`, migration `v1` |

Sections 1–4 are preparation. Section 5 covers the first deployment, which is done, and every later one. The rollback and offline steps in sections 6 and 7 have not been run. Section 8 lists what is still unverified.

Deployment is manual, with the pinned Wrangler. The target is Cloudflare's native HTTPS endpoint, `https://google-sheets-crm-mcp.ashishpadave.workers.dev/mcp`. There is no custom domain, route, tunnel or CI/CD.

## 1. Prerequisites and account limits

- Node.js 24 and `npm ci` ([local development](../development/local-development.md#prerequisites)).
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

- **This account is on Workers Paid** (confirmed by the owner). Signing the Google JWT and parsing the worksheet both use CPU. The [deployed run](tool-verification.md) reached 36 ms with 26 contacts, in either the Worker or its Durable Object. For another account, note that Workers Free allows 10 ms per HTTP request.
- Cloudflare applies its Browser Integrity Check to every `workers.dev` host. Clients that send a default library `User-Agent` (Cloudflare's example is Python `urllib`) can be refused with error 1010 before the Worker runs.
- Cloudflare recommends a route or custom domain for production. `workers.dev` is the approved choice for this demonstration.
- **The rate limit is per isolate, not global.** Authenticated requests are limited to 60 per minute with a burst of 10 ([rules and limitations](../development/local-development.md#rate-limit)). Cloudflare may serve one client from several isolates, so the effective limit can be higher. Unauthenticated requests are rejected but not limited, and count towards the daily request quota above.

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

All four are strings and none has a default. The accepted formats are in [local development](../development/local-development.md#configuration).

**Fixed limits, not variables.** The architecture proposed three more variables. The owner decided to keep these values fixed ([decision](https://github.com/ashishpadave/google-sheets-mcp/issues/52#issuecomment-7988930455)). The Worker does not read the variables, so setting them has no effect:

| Proposed variable | Current behaviour |
|---|---|
| `LOG_LEVEL` | No log level. Only safe error diagnostics are logged |
| `MAX_CONTACT_ROWS` | Fixed at the approved 5,000 (`MAX_CONTACTS` in `src/sheets/worksheet-contract.ts`) |
| `GOOGLE_API_TIMEOUT_MS` | Fixed at the approved 10,000 ms (`src/sheets/sheets-api.ts`, `src/google/token-exchange.ts`) |

**Why the variables are not in `wrangler.jsonc`.** That file is tracked, and the spreadsheet ID must not be. By default Wrangler deletes variables that the file does not list. `keep_vars` stops that, so the two values are given once and later deployments keep them. Wrangler shows `--var` values as `(hidden)`, but they are visible in the Cloudflare dashboard. The one exception is `JOURNAL_OPERATORS`, the list of [operators' public keys](journal-administration.md#2-set-up-an-operator): it is tracked so that every change is reviewed.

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

### First deployment (done, do not repeat)

These steps are kept as a record, and for deploying to another account. Run these in Bash from an up-to-date `main`, after section 4 passes. `main` must contain the rate limiter ([#57](https://github.com/ashishpadave/google-sheets-mcp/issues/57), `src/http/rate-limit.ts`), which the owner made a mandatory prerequisite.

1. **Deploy with the two variables.** Reading them from a prompt keeps them out of the shell history. The Worker rejects all MCP requests until the secrets of step 2 exist.

   ```sh
   read -rs SPREADSHEET_ID   # paste, then press Enter
   read -r SHEET_NAME
   npx wrangler deploy \
     --var "GOOGLE_SPREADSHEET_ID:$SPREADSHEET_ID" \
     --var "GOOGLE_SHEET_NAME:$SHEET_NAME"
   unset SPREADSHEET_ID SHEET_NAME
   ```

2. **Provision the secrets.** Each command deploys a new version immediately. They can also be set before step 1, as was done here: Wrangler then creates a placeholder Worker of the same name, which step 1 replaces. Use a new token, not the local one ([how to generate it](../development/local-development.md#rotating-the-token)).

   ```sh
   npx wrangler secret put GOOGLE_SERVICE_ACCOUNT_JSON < /path/outside/the/repository/key.json
   npx wrangler secret put MCP_BEARER_TOKEN      # paste at the prompt
   npx wrangler secret list                      # names only, never values
   ```

3. **Check the endpoint.** `GET /health` must return `200`, and `/mcp` must return `401` without a token. Then run this in Bash. Run the `read` line on its own and paste the token before pasting the rest; otherwise `read` takes the next line as the token. The check never displays the token or puts it in the shell history or the process list:

   ```sh
   URL=https://google-sheets-crm-mcp.ashishpadave.workers.dev/mcp
   read -rs TOKEN   # paste the token, then press Enter
   mcp() {
     printf 'Authorization: Bearer %s\n' "$TOKEN" | curl -sS -w '\nHTTP %{http_code}\n' "$URL" \
       -H @- -H 'Content-Type: application/json' \
       -H 'Accept: application/json, text/event-stream' -d "$1"
   }
   mcp '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"deploy-check","version":"1"}}}'
   mcp '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"search_contacts","arguments":{"query":"Lindqvist"}}}'
   unset TOKEN
   ```

   Both requests must return `200`, and the second must return one synthetic contact. A `401` means the token is not the deployed one.

### Later deployments: keep the journal

The write journal lives in the existing Durable Object. A redeployment keeps it only if the Worker keeps addressing the same object:

1. **Do not change** the Worker `name`, the `WRITE_COORDINATOR` binding, the `WriteCoordinator` class, the `v1` migration, the object name in `identity.ts`, or either Google Sheets variable. Do not use `--name` or `--env`, and do not delete the Worker first. Any of these leaves the journal behind, hiding unresolved writes.
2. From an up-to-date `main`, run section 4. `deployment-config.test.ts` guards the values in the repository, but not the variables stored on Cloudflare.
3. Run `npx wrangler deploy`, **without `--var`**. `keep_vars` keeps the stored variables, and the secrets stay as they are.
4. In the dashboard, check that both variables are present and unchanged. Then repeat the endpoint check above.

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

## 8. Known limitations

- **Journal persistence is verified on a separate test Worker, not on this one.** The journal and its write block survived an interrupted write, a redeployment and an idle period there ([results](journal-persistence-verification.md)). For this Worker's own namespace, that is inferred. `wrangler deploy` without `--var` kept the variables on the test Worker, but has not been run on this one.
- **The MCP tools are verified by one run, with one client at a time** ([results](tool-verification.md)). Concurrent use and load are not tested on the deployed Worker.
- **CPU time is unmeasured with a large worksheet or under load.** The 36 ms measured with 26 contacts (section 1) is to be revisited in a later performance and capacity review.
- **Plain HTTP is also answered.** `http://` requests to the `workers.dev` address are served, not redirected. Always configure clients with the `https://` URL, or the bearer token travels unencrypted.
- **An unresolved write blocks all writes**, and no tool exists yet to resolve one.
