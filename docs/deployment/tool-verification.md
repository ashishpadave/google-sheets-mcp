# Deployed tool verification: results

**Run on 2026-12-23** for issue [#55](https://github.com/ashishpadave/google-sheets-mcp/issues/55), against `https://google-sheets-crm-mcp.ashishpadave.workers.dev/mcp`, with synthetic data only.

## 1. Result

All three MCP tools work on the deployed Worker, through MCP Inspector and Claude Code. All 21 checks passed. Searches, adds, duplicate detection and enhancements behaved as documented, requests without the correct token were rejected, and the deployed logs held no private values that the checks look for.

**One open question:** the highest CPU time was 36 ms, with 26 contacts. Cloudflare documents 10 ms per HTTP request for the Free plan ([section 5](#5-limitations)).

**Environment:** Windows 11, Node.js 23.11.0, MCP Inspector 2.20.0, Claude Code 2.1.353, Worker version `ad2b4fd4`. The owner ran the checks and posted the [sanitized output](https://github.com/ashishpadave/google-sheets-mcp/pull/61#issuecomment-7998120166). Nobody else handled the token.

## 2. Deployed checks

Started at 15:21 UTC, on the `Deployed` worksheet.

| Check | Client | Observed |
|---|---|---|
| No token; incorrect token | HTTP | `401` for both |
| Discovery | Inspector | Exactly `add_contact`, `enhance_contact`, `search_contacts` |
| Search for all contacts | Inspector | 25 contacts |
| Add a contact with a blank phone | Inspector | `CREATED` |
| Same add again, same key | Inspector | `IDEMPOTENT_REPLAY` |
| Add with the same email and a new key | Inspector | `DUPLICATE_CONTACT`, 1 candidate |
| Enhance with `confirm` missing, then `false` | Inspector | Input rejected, both times |
| Confirmed fill of the blank phone | Inspector | `ENHANCED`, changed: phone |
| Same request again, now a stale preview | Inspector | `STALE_CONTACT` |
| Fill of a populated field | Inspector | `FILL_TARGET_POPULATED` |
| Confirmed replacement of the company | Inspector | `ENHANCED`, changed: company |
| Replacement with the same value | Inspector | `NO_EFFECTIVE_CHANGES` |
| Search for all contacts again | Inspector | 26 contacts: the new one with both changes, and the other 25 unchanged |
| Discovery, then one search | Claude Code | Connected, the same three tools, and the 2 expected contacts |

**Earlier run without a valid token** (14:36 UTC, version `9a7fb20a`): `/health` returned `200`. `tools/list` and `search_contacts` returned the same `401 UNAUTHENTICATED` with no token and with a random one, and `tools/list` returned `401` with `Basic` instead of `Bearer`.

## 3. Google and configuration failures

These ran in local copies of the Worker (`wrangler dev`), because causing them on the deployed Worker would mean changing its configuration. The first three used the real Google API. Each case called `search_contacts` and `add_contact`.

| Cause | Observed for both tools |
|---|---|
| Worksheet does not exist | `SHEET_NOT_FOUND` |
| Spreadsheet ID does not exist | `SHEET_NOT_FOUND` |
| Worksheet has the wrong header (`BadHeader`) | `SHEET_SCHEMA_MISMATCH` |
| Service-account key is not valid | `CONFIGURATION_ERROR`, without calling Google |

**Not exercised live:** a permission refusal (HTTP 403), Google rate limiting, timeouts and Google outages. Causing a 403 would mean changing how the spreadsheet is shared. Automated tests cover these with simulated Google responses.

## 4. Logs

`wrangler tail` captured 91 events during the run in section 2.

- **Useful signals:** one line each for `STALE_CONTACT`, `FILL_TARGET_POPULATED` and `NO_EFFECTIVE_CHANGES`, with the tool name. Input rejected for a missing confirmation, and `401` responses, are not logged by the application.
- **Private values: none found.** The search used the exact bearer token, the values of the new contact, and the names and emails of the seed contacts. Authorization headers had to be shown as `REDACTED`. Google credentials and spreadsheet IDs were searched for by their format, not their exact values.
- **Outcomes** were `ok` and `canceled`. No event reported an exception or an exceeded limit. Cloudflare describes canceled requests as the client disconnecting before the response finished. That is the likely cause here, since every call returned its expected result, but the individual events were not examined.

The logs of the earlier run, and of the local failures in section 3, were searched for the exact spreadsheet ID and service-account values too. Nothing was found.

## 5. Limitations

- **CPU time may exceed the Free plan's limit.** The run reached 36 ms with 26 contacts, and no request was stopped for it. Cloudflare documents 10 ms per HTTP request on Workers Free. The logs cover both the Worker and its Durable Object, and the check did not record which of them used 36 ms, so it may not count against that limit. The account's plan was not checked, and larger worksheets were not measured. On the Free plan, requests could be refused with error 1102.
- **One run, one client at a time.** Concurrent use and load were not tested on the deployed Worker.
- **Claude Code did not write.** It did discovery and one search. All writes went through Inspector.
- **Claude Desktop** was not tested against the deployed endpoint.
- The new synthetic contact stays in the worksheet, because no tool deletes contacts.

## 6. Reproduce

Needs approval: each run adds one synthetic contact to the `Deployed` worksheet and enhances it. Wrangler must be logged in, to read the logs.

```sh
node scripts/verify-deployed-tools.mjs
```

[The script](../../scripts/verify-deployed-tools.mjs) asks for the token without displaying it, and prints check names, codes and counts only. It takes about 90 seconds, because it stays within the rate limit. It stops at the first unexpected write result. In that case, do not run it again before finding the cause.
