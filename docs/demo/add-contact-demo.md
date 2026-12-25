# Demo: add_contact reliability and live integration

How to reproduce the `add_contact` verification for [issue #37](https://github.com/ashishpadave/google-sheets-mcp/issues/37). It builds on the [search demo](search-contacts-demo.md): the same dedicated synthetic spreadsheet, service account and `.dev.vars`. There are three kinds of evidence:

| Evidence | Command | Needs credentials or network |
|---|---|---|
| Automated reliability tests | `npm test` (also part of `npm run check`) | No |
| Live Google Sheets check | `npm run test:live -- test/live/add-contact.live.ts` | Yes: `.dev.vars`, and the service account must be an **Editor** of the synthetic spreadsheet |
| MCP client demonstration | `npm run dev` with an override for the worksheet + MCP Inspector CLI | Yes, as for the live check, plus an `AddDemo` worksheet |

Use synthetic data only. Never point this at a spreadsheet holding real people's details.

## What is and is not guaranteed

- Writes from **this server** are serialized by one Durable Object per spreadsheet and worksheet ([ADR-004](../architecture/decisions/ADR-004-durable-object-write-coordinator.md)). Through that path, concurrent or retried adds cannot create a second row for the same idempotency key or the same normalized email.
- Google Sheets has no transactions or unique constraints. Nothing here protects against people or other programs editing the spreadsheet directly, and the append itself is not transactional.
- An append whose outcome cannot be established (a timeout, a lost response, a 5xx after sending, or an object stopped mid-request) is **never sent again**. The coordinator reconciles it by reading the sheet. It becomes `SUCCEEDED` only if a row has the expected `contact_id` *and* the journaled payload hash. Otherwise it becomes `UNRESOLVED`. A missing row, or time passing, is never treated as proof that the append failed.
- An `UNRESOLVED` entry blocks **every** write to that worksheet's coordinator, with `WRITE_UNRESOLVED`. A row that lands later does not lift the block. Tests show it surviving the object's restart and reactivation in local `workerd` (abort and eviction). Surviving a real deployment or redeployment is expected from Durable Object storage, but has not been verified: that needs a deployed test (ADR-004).
- **No operator-resolution interface exists in this milestone.** Nothing in the server can clear an `UNRESOLVED` entry. If one appears in a real environment, writes stay blocked until a later milestone provides the restricted resolution mechanism (ADR-004, "Operator recovery"). `search_contacts` keeps working, because reads do not go through the coordinator.

## 1. Automated reliability tests

```sh
npx vitest run test/reliability
```

[`test/reliability/add-contact-reliability.test.ts`](../../test/reliability/add-contact-reliability.test.ts) runs inside workerd. It builds the coordinator the way the `WriteCoordinator` Durable Object does: `ContactWriteCoordinator`, the journal in real SQLite-backed object storage, and the real Google Sheets adapter. Google is replaced by an in-memory Sheets API ([`test/helpers/sheets.ts`](../../test/helpers/sheets.ts)), and faults are injected into its HTTP answers. Each test addresses an object of its own through the deterministic identity, so an entry one test leaves `UNRESOLVED` blocks only that test.

| Scenario | Checked |
|---|---|
| 8 concurrent adds, same key, same normalized payload (spelled differently) | 1 `CREATED`, 7 `IDEMPOTENT_REPLAY` with the same contact, 1 append request, 1 row; a retry after an object restart is still a replay |
| 5 concurrent adds, same key, different payloads | 1 `CREATED`, 4 `IDEMPOTENCY_CONFLICT`; 1 append; the stored row holds the first payload |
| 6 concurrent adds, distinct keys, emails equal after trim and lowercase | 1 `CREATED`, 5 `DUPLICATE_CONTACT` naming the new contact and its `record_version`; 1 append |
| Add whose email matches two seed contacts | Both candidates in worksheet order, with every field's `missing`/`equal`/`different`/`not_proposed` status; no write request; worksheet and journal unchanged |
| Add with no duplicate | Exactly one row: the contact ID derived from the key, normalized fields, the server's `created_at`, blank `updated_at`; the journal holds the payload hash |
| Formula-like values (`=HYPERLINK(…)`, `+SUM(1,1)`, `@cmd`) | Sent with `valueInputOption=RAW` and read back as typed |
| Journal at the dispatch boundary | When the append request is sent, durable storage already holds the entry as `PENDING` with `attempt_count` 1; the stored sequence is `PENDING/0`, `PENDING/1`, `SUCCEEDED/1` |
| HTTP 403 on append | Definite: `FAILED`, `CONFIGURATION_ERROR`; later writes proceed |
| Timeout, lost connection or 503 **after** the row landed | Reconciled to `SUCCEEDED`, result `CREATED`; the append was sent once |
| Timeout, lost connection or 500 **without** the row | `UNRESOLVED`, never `FAILED`; every later write, including a retry with the same key, gets `WRITE_UNRESOLVED`; no further append |
| 503, and the row with the expected ID holds different values | `UNRESOLVED` (the payload hash does not match) |
| Reconciliation read fails | Entry stays `PENDING`; writes are blocked; once reads work and the row is found, it reconciles to `SUCCEEDED` before the next write |
| Object aborted mid-append, row landed | After restart, reconciled to `SUCCEEDED` before the next write; a retry is a replay; never resent |
| Object aborted mid-append, no row | After restart, `UNRESOLVED`; still blocking after a row lands late and after a further restart; the entry is unchanged |
| `search_contacts` through MCP while writes are blocked | Returns seed contacts; `add_contact` reports `WRITE_UNRESOLVED` |

These sit alongside the existing unit and failure-injection tests in `test/application/write-coordinator.test.ts`, `test/coordinator/` and `test/mcp/add-contact-tool.test.ts`.

## 2. Live Google Sheets check

### Setup

1. Complete sections 1 and 2 of the [search demo](search-contacts-demo.md).
2. In the spreadsheet's **Share** dialog, change the service account's role from **Viewer** to **Editor**. `add_contact` appends rows, and the live check creates and deletes its own worksheet tab.

### Run

```sh
npm run test:live -- test/live/add-contact.live.ts
```

`npm run test:live` with no argument runs this, the read-only search check and the [enhance_contact check](enhance-contact-demo.md#2-live-google-sheets-check) together.

### What it does

[`test/live/add-contact.live.ts`](../../test/live/add-contact.live.ts) runs in workerd with the bindings from `.dev.vars` and real calls to Google.

- **Isolation.** It never writes to the configured seed worksheet. It creates a new tab for this run only (`LiveAdd <timestamp> <random>`), writes the contract header into it, and makes every add there. The coordinator's identity comes from the spreadsheet ID and worksheet name, so the run also gets its own coordinator and journal. These live in the test run's own local storage, not in `wrangler dev`'s persisted state. The normal demo coordinator can never be blocked by this test.
- **Scenarios:**
  - **Add.** A synthetic contact whose company is `=1+1` and whose notes start with `@`. Exactly one row is added. Read back with `valueRenderOption=UNFORMATTED_VALUE`, it still holds the text `=1+1`; a formula would read back as `2`.
  - **Duplicate email.** A new key with the same email, spelled with different case and spaces, returns `DUPLICATE_CONTACT` with a comparison preview. The tab is unchanged.
  - **Idempotent retry.** The same key and payload returns `IDEMPOTENT_REPLAY` with the same contact. There is still one row.
  - **Idempotency conflict.** The same key with a different name returns `IDEMPOTENCY_CONFLICT`. The tab is unchanged.
  - **Lost response.** The append really reaches Google, but the test discards the response. The coordinator reconciles by reading, finds the row, and returns `CREATED`. The append was sent once.
  - **Ambiguous append with no row.** The test fails the append before it is sent, so to the coordinator it looks like a timeout. The entry becomes `UNRESOLVED`, and the next add to this run's coordinator is refused. This deliberately leaves only this run's coordinator blocked, and it runs last.
  - **Seed check.** The configured worksheet reads exactly the same before and after the run.
- **Cleanup.** The test deletes only the tab it created, after confirming its sheet ID and title, and never touches the seed worksheet.
- Failure messages carry HTTP status codes only, never the spreadsheet ID, tokens or response bodies. A `403` usually means the service account is still a Viewer.
- **Quota.** Google's Sheets API allows a limited number of read requests per minute. Running the live checks several times in a row can hit it (`429`). The test's own requests (tab setup, raw reads, cleanup) wait and retry, but a `429` on the adapter's reads fails the test. Wait a minute and run it again. If cleanup ever fails, a `LiveAdd …` tab is left behind: delete it by hand, and only that tab.

## 3. MCP client demonstration

The demonstration writes to a separate tab, so the 25-contact seed that the search demo and its live check depend on stays unchanged. It also uses a separate coordinator identity from any other worksheet.

### Setup

Add a tab named exactly `AddDemo` to the synthetic spreadsheet, with this header row in A1:H1 and nothing else:

```text
contact_id	name	email	phone	company	notes	created_at	updated_at
```

(Paste the line into A1; the tabs split it into columns.)

### Run

Start the Worker on localhost only, pointing it at the `AddDemo` tab. `--var` overrides the value in `.dev.vars` for this run only. Every request needs the [bearer token](../development/local-development.md#endpoint-authentication) from `.dev.vars`:

```sh
npm run dev -- --ip 127.0.0.1 --port 8787 --var GOOGLE_SHEET_NAME:AddDemo
```

In another terminal (Git Bash shown):

```sh
read -rs MCP_TOKEN   # paste the MCP_BEARER_TOKEN value from .dev.vars, then press Enter
inspect() {
  npx -y @modelcontextprotocol/inspector@2.20.0 --cli http://127.0.0.1:8787/mcp --transport http \
    --header "Authorization: Bearer $MCP_TOKEN" "$@"
}

# Tool discovery: add_contact and search_contacts
inspect --method tools/list

# 1. Successful add
KEY=$(node -e "console.log(crypto.randomUUID())")
inspect --method tools/call --tool-name add_contact \
  --tool-arg idempotency_key=$KEY --tool-arg "name=Demo Add Person" \
  --tool-arg email=demo.add@example.net --tool-arg "phone=+44 20 7946 0199" \
  --tool-arg "company=Synthetic Demo Ltd"

# 2. Idempotent retry: the same command, the same KEY
inspect --method tools/call --tool-name add_contact \
  --tool-arg idempotency_key=$KEY --tool-arg "name=Demo Add Person" \
  --tool-arg email=demo.add@example.net --tool-arg "phone=+44 20 7946 0199" \
  --tool-arg "company=Synthetic Demo Ltd"

# 3. Duplicate email: a new key, the same email in different case
inspect --method tools/call --tool-name add_contact \
  --tool-arg idempotency_key=$(node -e "console.log(crypto.randomUUID())") \
  --tool-arg "name=Demo Add Duplicate" --tool-arg email=Demo.Add@Example.NET

# Search still works on the same tab
inspect --method tools/call --tool-name search_contacts --tool-arg "query=demo add"
```

Expected results:

1. `{"outcome":"CREATED","written":true,"contact":{…},"operation_id":"…"}`. One row appears in `AddDemo`.
2. `{"outcome":"IDEMPOTENT_REPLAY","written":false,"contact":{…}}` with the same contact. No new row.
3. `{"outcome":"DUPLICATE_CONTACT","written":false,"candidates":[{"contact":{…},"record_version":"…","fields":{…}}]}`. No new row.

The demo's coordinator keeps its journal in `wrangler dev`'s local state (`.wrangler/state`), under the identity for the `AddDemo` tab. To run the demonstration again, use a new email, or clear the `AddDemo` data rows by hand (not the header). Deleting rows does not touch the journal: an add whose key is already journaled simply finds no row and appends again.

## Recorded evidence

Recorded on 2026-12-23 (Windows 11, Node 24.24.0, Wrangler 4.176.2, MCP Inspector 2.20.0) against the dedicated synthetic spreadsheet, with the service account as Editor. Full details are in [PR #41](https://github.com/ashishpadave/google-sheets-mcp/pull/41). Spreadsheet IDs, tokens and credentials are left out.

- `npm run test:live`: 2 files, 16 tests passed (`search.live.ts` 9, `add-contact.live.ts` 7). The run's cleanup deleted its own tab without error; the cleanup step fails the run if it cannot. The seed check passed.
- MCP Inspector against `wrangler dev --var GOOGLE_SHEET_NAME:AddDemo`:
  - `tools/list` returned `search_contacts` and `add_contact`.
  - The add returned `CREATED`, `written: true`, with `contact_id` `47437868-a2dc-50b3-bfa7-29d4cf294c15`, `name` `Demo Add Person`, email `demo.add@example.net`, and the server's `created_at`.
  - The same command again returned `IDEMPOTENT_REPLAY`, `written: false`, with the identical contact.
  - A new key with `Demo.Add@Example.NET` returned `DUPLICATE_CONTACT`, `written: false`. Its one candidate was that contact, with statuses name `different`, email `equal`, and phone, company and notes `not_proposed`.
  - `search_contacts` `query=demo add` returned `count: 1`, so the retry wrote no second row.
- The Worker log held only request lines. Wrangler's binding table showed the secret as `(hidden)`, and no token, key or contact value appeared.
