# Deployed tool verification: results

**Status: in progress** for issue [#55](https://github.com/ashishpadave/google-sheets-mcp/issues/55). Checks that need the deployed bearer token have not been run.

**Environment:** 2026-12-23, Windows 11, Node.js 24.24.0, Wrangler 4.176.2, live Worker version `9a7fb20a`. Synthetic data only.

## 1. Deployed endpoint without a valid token

Run at 14:36 UTC against `https://google-sheets-crm-mcp.ashishpadave.workers.dev`.

| Request | Observed |
|---|---|
| `GET /health` | `200 {"status":"ok"}` |
| `tools/list` and `search_contacts`, no token | `401 UNAUTHENTICATED` for both |
| `tools/list` and `search_contacts`, random token | `401 UNAUTHENTICATED` for both, with the same body as for no token |
| `tools/list`, `Basic` instead of `Bearer` | `401` |

## 2. Google and configuration failures

These ran in local copies of the Worker (`wrangler dev`), because causing them on the deployed Worker would mean changing its configuration. The first three used the real Google API. Each case called `search_contacts` and `add_contact`.

| Cause | Observed for both tools |
|---|---|
| Worksheet does not exist | `SHEET_NOT_FOUND` |
| Spreadsheet ID does not exist | `SHEET_NOT_FOUND` |
| Worksheet has the wrong header (`BadHeader`) | `SHEET_SCHEMA_MISMATCH` |
| Service-account key is not valid | `CONFIGURATION_ERROR`, without calling Google |

**Not exercised live:** a permission refusal (HTTP 403), rate limiting, timeouts and Google outages. Causing a 403 would mean changing how the spreadsheet is shared. Automated tests cover these with simulated Google responses.

## 3. Logs

| Log | Observed |
|---|---|
| Deployed (`wrangler tail`), 6 requests from section 1 | All `ok`. The `Authorization` header is shown as `REDACTED` |
| Local, the 8 tool calls of section 2 | One line per failure with the tool and error code, and the reason for searches |

Both were searched for the exact spreadsheet ID, the service account's email, project, client ID, key ID and private key, and the tokens. The local logs were also searched for the submitted email. **No matches.** This does not yet cover a deployed request that handles contact data.

## 4. Not yet run

- Discovery and all three tools through MCP Inspector.
- Duplicate detection, fill and confirmed replacement.
- A real MCP client.
- Deployed logs during authenticated tool calls.

The owner runs these with [`verify-deployed-tools.mjs`](../../scripts/verify-deployed-tools.mjs), so that nobody else handles the token:

```sh
node scripts/verify-deployed-tools.mjs
```

It asks for the token without displaying it, and prints check names, codes and counts only. Each run adds one synthetic contact to the `Deployed` worksheet and enhances it, so it needs approval. It takes about 90 seconds, because it stays within the rate limit.

**Rehearsed locally** on 2026-12-23, with a throwaway token, the `AddDemo` worksheet and the real Google API: all 20 checks passed. This is not evidence for the deployed Worker. The rehearsal does not cover the deployed logs.
