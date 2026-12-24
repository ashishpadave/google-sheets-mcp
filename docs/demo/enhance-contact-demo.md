# Demo: enhance_contact reliability and live integration

How to reproduce the `enhance_contact` verification for [issue #45](https://github.com/ashishpadave/google-sheets-mcp/issues/45). It uses the same dedicated synthetic spreadsheet, service account (as **Editor**) and `.dev.vars` as the [add_contact demo](add-contact-demo.md).

| Evidence | Command | Needs credentials or network |
|---|---|---|
| Automated reliability tests | `npm test` (also part of `npm run check`) | No |
| Live Google Sheets check | `npm run test:live -- test/live/enhance-contact.live.ts` | Yes |
| MCP client demonstration | `npm run dev` on the `AddDemo` tab + MCP Inspector CLI | Yes |

Use synthetic data only. Never point this at a spreadsheet holding real people's details.

## What is and is not guaranteed

- **Between this server's own requests**, enhancements and adds to one worksheet are serialized by one Durable Object ([ADR-004](../architecture/decisions/ADR-004-durable-object-write-coordinator.md)). Each request re-reads the contact, so a second change based on the same preview is rejected with `STALE_CONTACT` instead of overwriting the first.
- **External edits can race with an enhancement.** Google Sheets has no row-level compare-and-swap. The server reads the row, checks its fingerprint and then writes the whole row, as separate requests. A manual edit made *before* the read is detected as stale. An edit made *between* the read and the write can be overwritten, and rows sorted, inserted or deleted in that window can misdirect the write. The fingerprint check narrows this window but cannot close it. Nothing here is transactional.
- An update whose outcome cannot be established is **never sent again**. The coordinator reads the contact. The entry becomes `SUCCEEDED` only if the contact's fingerprint equals the expected post-write fingerprint, otherwise `UNRESOLVED`. If that read itself fails, the entry stays `PENDING` and also blocks writes until a later read decides it.
- An `UNRESOLVED` entry blocks **every** write to that worksheet's coordinator, even if the update lands later. Tests show this surviving object restarts in local `workerd`. Surviving a real deployment has not been verified. No operator-resolution interface exists yet.
- `confirm: true` is the client's statement that the user approved. The server cannot verify it.

## 1. Automated reliability tests

```sh
npx vitest run test/reliability/enhance-contact-reliability.test.ts
```

[`enhance-contact-reliability.test.ts`](../../test/reliability/enhance-contact-reliability.test.ts) builds the coordinator the way the Durable Object does, with the journal in real object storage and the real Sheets adapter. Google is replaced by an in-memory Sheets API, and faults are injected into its answers to the update request. Each test has its own coordinator.

| Scenario | Checked |
|---|---|
| Fill and replace in one request | Only the selected cells and `updated_at` change; other cells and rows are kept; sent with `valueInputOption=RAW` |
| Fill of a populated field, replacement of a blank one, no-op, stale preview, missing contact, missing or false `confirm` | Rejected with the specific code; no write request, no journal entry, worksheet unchanged |
| 4 concurrent changes from one preview | The first is written; 3 are `STALE_CONTACT`; one update request. A fresh preview then builds on the first change |
| 3 concurrent enhancements of different contacts, plus an add | All succeed; update requests never overlap |
| Journal at the dispatch boundary | `PENDING`/0, then `PENDING`/1 already in durable storage when the update is sent, then `SUCCEEDED`/1 |
| HTTP 403 | `FAILED`; row unchanged |
| Timeout, lost response or 503 **after** the update landed | Reconciled to `SUCCEEDED`; sent once |
| Timeout, lost connection or 500 **without** the update | `UNRESOLVED`; still blocks enhancements and adds after a restart; sent once |
| 503, and the contact matches neither version | `UNRESOLVED` |
| Reconciliation read fails | Stays `PENDING` and blocks, across a restart; `SUCCEEDED` once a read proves it |
| Object aborted mid-update, update landed | `SUCCEEDED` before the next write; repeating the request is `STALE_CONTACT` |
| Object aborted mid-update, no evidence | `UNRESOLVED`; still blocks after the update lands late and after two more restarts |
| The three tools through an MCP client | `add_contact` duplicate preview → `enhance_contact` → `search_contacts` shows the result; search still works while writes are blocked |

The rules themselves are covered in more detail by `test/application/enhance-contact.test.ts`, `test/application/enhance-coordinator.test.ts` and `test/mcp/enhance-contact-tool.test.ts`.

## 2. Live Google Sheets check

```sh
npm run test:live -- test/live/enhance-contact.live.ts
```

[`enhance-contact.live.ts`](../../test/live/enhance-contact.live.ts) creates a worksheet tab for the run (`LiveEnhance <timestamp> <random>`), writes three synthetic rows into it, and enhances the middle one. The tab name gives the run its own coordinator and journal. At the end it deletes only that tab, and checks that the configured seed worksheet reads the same as before. The checks are:

- **Fill** blank phone and notes (`=1+1` stays text), then **replace** the company only. The whole tab is compared after each.
- **No-op** and **missing or false confirmation**: rejected, no write request, tab and journal unchanged.
- **Stale preview**, after an earlier enhancement and after a manual cell edit that leaves `updated_at` alone: rejected in the same way.
- **Two concurrent changes** from one preview: one is written, the other is `STALE_CONTACT`.

**No failure is injected live.** A scenario that may leave an entry `UNRESOLVED` must use a dedicated spreadsheet and coordinator, and no second spreadsheet is set up. Ambiguous enhancements are therefore verified only by the automated tests above, not against Google.

If cleanup ever fails, delete the leftover `LiveEnhance …` tab by hand, and only that tab. The quota note in the [add_contact demo](add-contact-demo.md#2-live-google-sheets-check) applies here too.

## 3. MCP client demonstration

This uses the `AddDemo` tab from the [add_contact demo](add-contact-demo.md#3-mcp-client-demonstration), so the search seed stays unchanged. Each run adds one new synthetic contact and enhances only that one. Every request needs the [bearer token](../development/local-development.md#endpoint-authentication) from `.dev.vars`. Keep the Worker on localhost:

```sh
npm run dev -- --ip 127.0.0.1 --port 8787 --var GOOGLE_SHEET_NAME:AddDemo
```

In another terminal (Git Bash):

```sh
read -rs MCP_TOKEN   # paste the MCP_BEARER_TOKEN value from .dev.vars, then press Enter
inspect() {
  npx -y @modelcontextprotocol/inspector@2.20.0 --cli http://127.0.0.1:8787/mcp --transport http \
    --header "Authorization: Bearer $MCP_TOKEN" "$@"
}
EMAIL="demo.enhance.$(date +%s)@example.net"
uuid() { node -e "console.log(crypto.randomUUID())"; }

# Tool discovery: search_contacts, add_contact, enhance_contact
inspect --method tools/list

# 1. Add a synthetic contact with a blank phone
inspect --method tools/call --tool-name add_contact \
  --tool-arg idempotency_key=$(uuid) --tool-arg "name=Demo Enhance Person" \
  --tool-arg email=$EMAIL --tool-arg "company=Synthetic Demo Ltd"

# 2. Preview: a new key and the same email give DUPLICATE_CONTACT.
#    Copy contact_id and record_version from its candidate.
inspect --method tools/call --tool-name add_contact \
  --tool-arg idempotency_key=$(uuid) --tool-arg "name=Demo Enhance Person" \
  --tool-arg email=$EMAIL --tool-arg "company=Renamed Demo Ltd"
ID=...        # candidates[0].contact.contact_id
VERSION=...   # candidates[0].record_version

# 3. Confirmed fill
inspect --method tools/call --tool-name enhance_contact \
  --tool-arg contact_id=$ID --tool-arg expected_record_version=$VERSION \
  --tool-arg 'fill_fields={"phone":"+1 555 0146"}' --tool-arg confirm=true

# 4. The same command again: STALE_CONTACT, nothing written

# 5. Repeat step 2 for a fresh VERSION, then replace explicitly
inspect --method tools/call --tool-name enhance_contact \
  --tool-arg contact_id=$ID --tool-arg expected_record_version=$VERSION \
  --tool-arg 'replace_fields={"company":"Renamed Demo Ltd"}' --tool-arg confirm=true

# 6. Repeat step 2 for a fresh VERSION, then step 5 again: NO_EFFECTIVE_CHANGES.
#    With confirm=false: an input validation error.

inspect --method tools/call --tool-name search_contacts --tool-arg query=$EMAIL
```

In a real conversation the client shows the user the preview from step 2 and the exact change, and sends `confirm: true` only after approval. Here the person running the commands takes that role. After a tool error, the Inspector CLI also prints its own `tool_is_error` line.

## Recorded evidence

Recorded on 2026-12-23 (Windows 11, Node 24.24.0, Wrangler 4.176.2, MCP Inspector 2.20.0) against the dedicated synthetic spreadsheet. Spreadsheet IDs, tokens and credentials are left out.

- Live check: 1 file, 6 tests passed, including the seed comparison. Cleanup deleted the run's tab without error.
- MCP Inspector against `wrangler dev` on `AddDemo`:
  - `tools/list` returned `search_contacts`, `add_contact` and `enhance_contact`.
  - The add returned `CREATED`, and the preview `DUPLICATE_CONTACT`, for contact `c6d2a7aa-a68b-59d3-825e-374fe5993194`.
  - The fill returned `ENHANCED`, `written: true`, `changed_fields: ["phone"]`; company, notes and `created_at` were unchanged, and `updated_at` was set.
  - The same call again returned `STALE_CONTACT`.
  - With a fresh preview, the replacement returned `ENHANCED`, `changed_fields: ["company"]`.
  - The repeated replacement with a fresh preview returned `NO_EFFECTIVE_CHANGES`, and `confirm=false` returned `Confirmation must be true`.
  - `search_contacts` then returned `count: 1` with the new phone and company and the `updated_at` of the replacement, so the rejected calls wrote nothing.
- The Worker log held request lines and error codes only: no contact value, token or key.
