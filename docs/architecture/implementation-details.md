# Implementation details

How the code works, part by part. The [architecture](architecture.md) gives the overview, and the [ADRs](decisions/) hold the decisions and their reasons.

| Kind of statement | Where |
|---|---|
| Accepted design | [ADR-001 to ADR-006](decisions/) and the [journal recovery design](journal-recovery-design.md). These documents are authoritative |
| Implemented behaviour | This document, unless a passage says otherwise |
| Accepted but **not implemented** | Operator `resolve` and `export` ([journal administration](#journal-administration)) |
| Known limitations | [Consistency boundaries](#consistency-boundaries), below, and the [architecture's list](architecture.md#13-known-limitations-and-deferred-decisions) |

## Project structure and layering

```text
src/
  index.ts            Worker entry point; delegates to the router, no application logic
  http/router.ts      Routes /mcp and /health; JSON 404/405
  http/authentication.ts
                      Bearer-token check in front of /mcp
  http/rate-limit.ts  Per-isolate rate limit for authenticated /mcp requests
  http/batch.ts       Refusal of JSON-RPC batches
  http/responses.ts   JSON response helpers outside the MCP handler
  mcp/handler.ts      Stateless MCP Streamable HTTP handler
  mcp/server.ts       Per-request MCP server factory; registers the tools
  mcp/tools/          One module per MCP tool (search_contacts, add_contact, enhance_contact)
  mcp/tool-errors.ts  Safe tool-error mapping and logging
  config/config.ts    Validated runtime configuration and ConfigurationError
  google/             Service-account authentication: PEM decoding, RS256 JWT,
                      token exchange, per-isolate access-token provider, errors
  domain/contacts/    Contact model, Zod schemas, normalization, contact IDs and
                      record-version fingerprint; no infrastructure dependencies
  domain/journal/     Write journal entry model, schemas, status-transition
                      rules and add payload hash (ADR-004); no storage or execution
  application/contacts/
                      ContactRepository port and ContactRepositoryError;
                      search-contacts.ts, the search use case
  application/writes/ Write coordinator logic: queue, journal port,
                      retention, reconciliation; no Cloudflare types
  application/journal-admin/
                      Operator list and inspect: signed-request checks and results
  coordinator/        WriteCoordinator Durable Object, its journal storage and
                      deterministic identity; JournalAdmin RPC entrypoint
  sheets/             Google Sheets adapter: worksheet contract and row mapping,
                      Sheets API client (timeouts, read retries), repository
admin/                Local operator tool (Node.js) for journal list and inspect
test/                 Vitest tests, run in workerd (helpers/ holds test fixtures;
                      integration/ holds the cross-request auth test; domain/
                      holds the contact domain tests; sheets/ the adapter tests;
                      application/ and mcp/ the search and coordinator tests;
                      coordinator/ the Durable Object tests; reliability/ the
                      fault-injection tests; admin/ the operator tool tests, run
                      in Node.js; live/ the live Sheets checks, run only by
                      npm run test:live)
scripts/              Owner-run checks of the deployed MCP tools and of the
                      operator access path
docs/demo/            Synthetic demo spreadsheet seed and demo guides
biome.json            Biome formatting and lint configuration
wrangler.jsonc        Wrangler configuration (workers.dev endpoint; write coordinator binding)
.dev.vars.example     Placeholder local configuration; copy to .dev.vars
```

Transport (`http/`, `mcp/handler.ts`) is kept apart from MCP server definition (`mcp/server.ts`). Configuration (`config/`), Google authentication (`google/`) and the Sheets adapter (`sheets/`) are independent of both. `mcp/handler.ts` is the one place that joins configuration to the adapter for a request. The adapter depends on the application's port (`application/`), never the other way round. Application services such as the search use case live in `application/`, and MCP tool modules only adapt them.

Biome enforces two of these boundaries: `src/domain/` may import only Zod, `uuid` and domain code, and `src/application/` may not import Google, Sheets, MCP or HTTP code ([lint rules](../development/testing.md#formatting-and-linting)).

## Google service-account authentication

[`src/google/`](../../src/google/) obtains a Google access token without any Google client library or Node.js API:

1. **Sign.** The `private_key` is imported with Web Crypto as a non-extractable RSASSA-PKCS1-v1_5 SHA-256 key. The JWT assertion carries `iss` (the service-account email), `scope` (`https://www.googleapis.com/auth/spreadsheets`), `aud` (`https://oauth2.googleapis.com/token`), `iat` and `exp` (one hour later), and is signed RS256.
2. **Exchange.** One `fetch` POST of the assertion as a JWT-bearer grant to Google's token endpoint. The response must contain a non-empty `access_token`, `token_type` `Bearer` and a positive integer `expires_in`; expiry counts from when the request was sent. Redirects are not followed.
3. **Time limit and retries.** Each exchange, signing included, has the approved 10-second Google API timeout. There is no retry inside the exchange: the Sheets adapter's bounded read-retry policy would otherwise multiply attempts. A failed exchange is not cached, so the next call starts a new one.
4. **Cache.** Each isolate keeps one token per service account in memory (`getIsolateAccessTokenProvider`) and reuses it until 5 minutes before it expires. Concurrent callers in the isolate share one in-flight exchange. The cache is an optimisation only: an evicted isolate, or another isolate, simply obtains its own token.

Failures raise a `GoogleAuthError`, with a `code` from the architecture's error model (`CONFIGURATION_ERROR`, `UPSTREAM_RATE_LIMITED`, `UPSTREAM_TIMEOUT` or `UPSTREAM_UNAVAILABLE`) and a more specific `reason`. Messages are fixed text. Credentials, private keys, assertions, access tokens and Google's error descriptions are never logged or included; only a known OAuth error name such as `invalid_grant` is kept.

**Cross-request sharing in `workerd`.** The Python spike found that a Worker request cannot safely wait on I/O that belongs to another request ([findings](evidence/technical-findings.md#cpython-and-workerd-differences)). The shared exchange therefore resolves to plain values only, with the response body read by the request that sent it. Each caller waits under its own deadline. An exchange still unfinished at its deadline, for example because the request that started it was cancelled, is abandoned and the next caller starts a new one. The `auth-integration` test confirms that separate concurrent Worker requests in one local isolate share the exchange without cross-request errors. Behaviour across isolates, eviction and Cloudflare's production runtime needs a deployed environment (validation plan GS-04).

## Contact domain

[`src/domain/contacts/`](../../src/domain/contacts/) holds the contact model and the rules every later operation and repository relies on. It is pure TypeScript and depends only on Zod and `uuid`: no Google Sheets, MCP transport, Durable Objects or persistence. A Biome `noRestrictedImports` rule on `src/domain/` fails the lint if anything else is imported.

- **Model.** A `Contact` has `contact_id`, `name`, `email`, `phone`, `company`, `notes`, `created_at` and `updated_at`, all strings. An absent optional value is `""`, as in the worksheet; `updated_at` is `""` until the contact is first modified. `contact_id`, `created_at` and `updated_at` are server-managed. `record_version` is derived, not stored.
- **Normalization.** Surrounding whitespace is trimmed from every field, and email is lowercased. Internal whitespace, phone punctuation and the text of names and companies are kept as entered (no reformatting, transliteration or Unicode normalization). Normalization is idempotent.
- **Validation.** Zod schemas for a stored contact (`contactSchema`, which requires already-normalized values), `add_contact` input (`addContactInputSchema`), enhancement field values (`contactEnhancementFieldsSchema`) and idempotency keys. Input schemas normalize first, then check the [approved limits](../requirements/operational-limits.md#1-input-limits), counted in Unicode characters after trimming. Name is required, and email or phone is required. Email syntax is checked with Zod's email pattern, which accepts ASCII addresses only. Control characters (Unicode category Cc) are rejected, except tab, line feed and carriage return inside notes. Unknown keys, including `contact_id`, `created_at`, `updated_at` and `record_version`, are rejected. An enhancement value must be non-blank: clearing a field is not an enhancement.
- **Duplicate email comparison.** `normalizeEmailForComparison` trims and lowercases only. Dots, plus-addressing and provider-specific rules are left alone (FR-08).
- **Contact IDs.** `deriveContactId(idempotencyKey)` returns the UUID v5 of the idempotency key (lowercase text form) in the application namespace **`9b2ded98-2489-4f9a-93de-83818c7a0a9f`** (`CONTACT_ID_NAMESPACE`). This value must never change: stored IDs were derived with it, and a retried add must derive the same ID to find a contact it already appended (ADR-003).
- **Record version.** `generateRecordVersion(contact)` is SHA-256, as 64 lowercase hex digits, of the UTF-8 bytes of `JSON.stringify` over `contact_id`, `name`, `email`, `phone`, `company`, `notes`, `updated_at`, in that order ([operational limits, section 5](../requirements/operational-limits.md#5-record-version-fingerprint)). `created_at`, row numbers and formatting are excluded. It detects stale previews; it is not an authorization credential.

## Google Sheets contact repository

Application code reaches contacts only through the `ContactRepository` port in [`src/application/contacts/`](../../src/application/contacts/contact-repository.ts): `findAll`, `findById`, `append` and `update`. The port carries no Google types, ranges or row numbers, and a Biome rule stops `src/application/` from importing Google, Sheets or transport code. [`src/sheets/`](../../src/sheets/) implements it against the Sheets API v4 with `fetch`; no Google client library is used. `search_contacts` reads through `findAll`. Only the [write coordinator](#write-coordinator) calls `append` and `update`; `add_contact` and `enhance_contact` reach it through the Durable Object, never the repository.

**Worksheet contract.** The configured worksheet's row 1 must be exactly `contact_id`, `name`, `email`, `phone`, `company`, `notes`, `created_at`, `updated_at`, in columns A to H, with nothing after column H. Contacts start at row 2. The adapter checks that the worksheet exists (as a grid sheet, title matched exactly) and that the header is exact. A missing, extra, renamed, reordered or differently cased header fails with `SHEET_SCHEMA_MISMATCH` (`HEADER_MISMATCH`). The adapter never creates, repairs or reorders a worksheet. To set one up, type the eight headers into row 1 by hand.

**Reading rows.** Cells are read raw (`valueRenderOption=FORMULA`): strings as stored, never formatted values or computed formula results. Omitted trailing cells become `""`, and rows that are entirely blank are skipped. Every other row must already be a canonical contact under the domain's `contactSchema`. Nothing is trimmed, lowercased or repaired, and a number or boolean cell is rejected. Each read checks every row, so one malformed row, a duplicated `contact_id` or more than 5,000 contacts fails the whole operation with a `SHEET_SCHEMA_MISMATCH` data-integrity error (`INVALID_CONTACT_ROW`, `DUPLICATE_CONTACT_ID`, `CAPACITY_EXCEEDED`). The error names the row and the failing fields, never the values. Columns A to H are read to the last row with data, so an over-capacity sheet is detected, not truncated. `record_version` is neither read nor written.

**Writes.** `append` adds one row of the eight values after the table (`values.append`, `valueInputOption=RAW`, `insertDataOption=INSERT_ROWS`). `update` finds the single row holding the ID and overwrites that row's A:H (`values.update`, `RAW`). RAW input stores every value as a literal string, so text such as `=SUM(A1)` is never evaluated. Both validate the contact first. `update` also rejects a contact whose ID differs from the target (`VALIDATION_ERROR`), a missing contact (`CONTACT_NOT_FOUND`) and a duplicated ID. Rows are located by a fresh read just before the write. The adapter does not coordinate writers: under ADR-004 all writes go through the write coordinator.

**Time limits, retries and errors.** Every request has the approved 10-second timeout. The time limit covers obtaining the access token as well as the request itself, so a slow token refresh cannot extend it.

- **Reads.** Metadata and values reads are retried at most twice, after a network failure, a timeout, or HTTP 429, 500, 502, 503 or 504. All attempts of one read share a single 10-second budget, access-token time included. A valid `Retry-After` is honoured when it fits in that budget; otherwise the rate-limit error is returned. Validation, permission, not-found and contract errors are not retried.
- **Writes.** Append and update are sent once and never retried. Once the request has been sent, a timeout, a lost connection or a 5xx answer sets `outcomeUnknown: true` on the error: the write may have been applied, and the caller must reconcile by re-reading. Any other failure, including running out of time while obtaining the access token, means the write was not applied.
- **Errors.** Failures are `ContactRepositoryError`s, with a `code` from the architecture's error model and a specific `reason`. Messages are fixed text. Google's response bodies, access tokens and contact values are never included, and nothing is logged.

**Validation cache.** Each isolate keeps one repository per configuration (`getIsolateContactRepository`), and it remembers a successful worksheet check, so later operations skip the metadata (worksheet existence) request. That is all it saves, and correctness never depends on it:

- Every operation reads row 1 again and checks the header before it returns data or writes. Reads and `update` fetch it with the data; `append` reads it just before appending.
- A worksheet deleted after the check makes that range request fail, so nothing is written.
- Any failure clears the cache, and failures are never cached.
- A new isolate checks again.

## MCP tools

### `search_contacts`

Read-only. It finds contacts whose name, email, phone or company contains the query, ignoring case. Notes are not searched.

| Argument | Rules |
|---|---|
| `query` | Required string. It is trimmed and must then be 1–200 characters. Inner spaces and punctuation are kept |
| `limit` | Optional integer from 1 to 100. Default 20 |

Any other argument is rejected, so a caller cannot choose a spreadsheet, worksheet or range. The result is `{ "contacts": [...], "count": n }`, as `structuredContent` and as JSON text. Contacts keep worksheet order and hold exactly the eight documented fields. No match is a valid empty result. The search reads the whole worksheet through the repository, at most 5,000 contacts, and filters in [`src/application/contacts/search-contacts.ts`](../../src/application/contacts/search-contacts.ts). A worksheet over capacity, or one with a malformed row, fails the call rather than returning partial results.

Failures are tool errors (`isError: true`) with the text `{"error":{"code":"…","message":"…"}}`. The code comes from the [architecture's error model](architecture.md#10-error-model), and the message is fixed text. Invalid arguments are rejected by the MCP SDK before the tool runs, and the message names the rule, not the value. Each failure logs one line holding the tool, code and repository reason, never contact data, credentials or configured values.

The tool receives the repository from `getIsolateContactRepository(getConfig(env))`, so only the configured spreadsheet and worksheet are used. Configuration is resolved when the tool is called, so discovery works without it. To try it with a synthetic spreadsheet in MCP Inspector or Claude Desktop, see the [search demo](../demo/search-contacts-demo.md).

### `add_contact`

Writes, through the [write coordinator](#write-coordinator). It adds one contact, unless the idempotency key was already used or contacts with the same email exist.

| Argument | Rules |
|---|---|
| `idempotency_key` | Required UUID, generated by the client. Trimmed and lowercased, so letter case does not matter |
| `name` | Required. Trimmed; 1–200 characters |
| `email` | Optional. Trimmed and lowercased; a valid ASCII address, at most 254 characters |
| `phone` | Optional. Trimmed; at most 50 characters |
| `company` | Optional. Trimmed; at most 200 characters |
| `notes` | Optional. Trimmed; at most 2,000 characters; tab and line breaks allowed |

Email or phone is required. The SDK validates arguments with the domain's canonical `addContactInputSchema` before the tool runs, so any other argument is rejected: the server-managed `contact_id`, `created_at`, `updated_at` and `record_version`, and any spreadsheet, worksheet or range. Blank optional values are stored as empty.

**Idempotency lifecycle.** The client generates one new UUID for each logical add and sends the same key, with the same values, for every retry of that add (after a timeout, a lost response or an `INTERNAL_ERROR`). The contact ID is derived from the key (UUID v5), so a retry finds the contact an earlier attempt created and returns it without writing. Reusing a key with different values is an `IDEMPOTENCY_CONFLICT`. A new contact always needs a new key.

**Duplicates.** If no contact has the key's contact ID and one or more contacts have the same email (trimmed and lowercased; phone numbers are not compared), nothing is appended and nothing is changed. The result lists every matching contact, in worksheet order, with a comparison of each field (`missing`: the contact's value is blank; `equal`; `different`; `not_proposed`: the add gives no value) and the contact's `record_version`, which an `enhance_contact` call needs. A duplicate result is not a saved contact.

Results are `structuredContent`, repeated as JSON text, with `written` true only when this call appended a row:

| `outcome` | Meaning | Other fields |
|---|---|---|
| `CREATED` | Exactly one row was appended | `contact` (the eight fields), `operation_id` (the journal entry) |
| `IDEMPOTENT_REPLAY` | A retry of an add that already succeeded; nothing written | `contact` (the stored contact) |
| `DUPLICATE_CONTACT` | Contacts with the same email exist; nothing written or changed | `candidates`: `[{ contact, record_version, fields: { name: { status, existing, proposed }, … } }]` |

Failures are tool errors, as for `search_contacts`, with a fixed message per code:

| Code | When | Extra field |
|---|---|---|
| `VALIDATION_ERROR` | The coordinator's own re-validation failed (the SDK normally rejects first) | |
| `IDEMPOTENCY_CONFLICT` | The key's contact exists with different values. Nothing written | `contact_id` |
| `WRITE_UNRESOLVED` | This add's outcome could not be established, or an earlier unresolved write blocks all writes until an operator resolves it. Retry only with the same key | `operation_id`, when this add was journaled |
| `CONFIGURATION_ERROR`, `SHEET_NOT_FOUND`, `SHEET_SCHEMA_MISMATCH` | Configuration, sharing or worksheet contract problem | `operation_id`, if the append itself was refused |
| `UPSTREAM_RATE_LIMITED`, `UPSTREAM_TIMEOUT`, `UPSTREAM_UNAVAILABLE` | Google could not serve the request | as above |
| `INTERNAL_ERROR` | Anything else, including a failed call to the Durable Object | |

Each failure logs one line with the tool, the code and, when there is one, the `operation_id`: never contact values, the idempotency key, credentials or Google's response text. A duplicate result logs nothing.

The tool only forwards: the Worker builds the coordinator address from validated configuration and calls the Durable Object's `addContact`, which re-validates the input and runs the idempotency check, the duplicate check and the journaled append in its serialized critical section ([ADR-004](decisions/ADR-004-durable-object-write-coordinator.md)). The tool module never calls the repository. `search_contacts` keeps its direct read path and never touches the coordinator.

Example invocation, with `npm run dev` running and `.dev.vars` pointing at a synthetic spreadsheet shared with the service account as **Editor** (MCP Inspector CLI, as in the [search demo](../demo/search-contacts-demo.md)). The [add_contact demo](../demo/add-contact-demo.md#3-mcp-client-demonstration) runs it against a separate `AddDemo` tab, so the search seed stays unchanged:

```sh
read -rs MCP_TOKEN   # paste the MCP_BEARER_TOKEN value from .dev.vars, then press Enter
inspect() {
  npx -y @modelcontextprotocol/inspector@2.20.0 --cli http://127.0.0.1:8787/mcp --transport http \
    --header "Authorization: Bearer $MCP_TOKEN" "$@"
}
KEY=$(node -e "console.log(crypto.randomUUID())")
inspect --method tools/call --tool-name add_contact \
  --tool-arg idempotency_key=$KEY --tool-arg "name=Demo Contact 99" \
  --tool-arg email=demo99@example.com --tool-arg "company=Synthetic Demo Ltd"
# Run the same command again with the same KEY: outcome IDEMPOTENT_REPLAY, nothing written.
# With a new KEY and the same email: outcome DUPLICATE_CONTACT, nothing written.
```

A `CREATED` result looks like this (values abbreviated):

```json
{
  "outcome": "CREATED",
  "written": true,
  "contact": {
    "contact_id": "…", "name": "Demo Contact 99", "email": "demo99@example.com",
    "phone": "", "company": "Synthetic Demo Ltd", "notes": "",
    "created_at": "2026-12-23T10:00:00.000Z", "updated_at": ""
  },
  "operation_id": "…"
}
```

### `enhance_contact`

Writes, through the [write coordinator](#write-coordinator). It updates one existing contact with changes the user has approved.

| Argument | Rules |
|---|---|
| `contact_id` | Required. The ID of the contact the user selected, a lowercase UUID |
| `expected_record_version` | Required. The `record_version` shown for that contact in the preview, copied unchanged (64 lowercase hex digits) |
| `fill_fields` | Object with values for fields that are currently **blank** |
| `replace_fields` | Object with new values for **populated** fields the user explicitly chose to replace |
| `confirm` | Required. Must be the boolean `true` |

At least one of `fill_fields` and `replace_fields` is required, and a field must not be in both. Each accepts only `name`, `email`, `phone`, `company` and `notes`, with the limits and normalization of `add_contact`; a value must not be blank, so a field cannot be cleared. The SDK validates arguments with the domain's canonical `enhanceContactInputSchema` before the tool runs. A missing or false `confirm`, a server-managed field (`created_at`, `updated_at`, `record_version`) and a spreadsheet or worksheet are all rejected there.

**Confirmation.** Before calling, the client must show the user the selected contact and every exact change, and obtain explicit approval. If the user declines, the client makes no call. `confirm: true` is the client's statement that this happened. The server cannot verify it, and it is not proof of human consent.

**Fill and replace.** Filling never overwrites a value, and a replacement never applies to a blank field. If any field is in the wrong collection, the whole request is rejected and the error names the fields. A requested value equal to the current one is ignored and left out of `changed_fields`; a request that changes nothing is rejected.

**Stale previews.** The coordinator re-reads the contact and compares its `record_version` with `expected_record_version`. Any difference, including a manual edit that left `updated_at` alone, is a `STALE_CONTACT` error and nothing is written. The client then needs a fresh preview and a new approval. A successful enhancement also changes the `record_version`, so repeating the same call is rejected as stale.

**Where the preview comes from.** At present only a `DUPLICATE_CONTACT` result carries a `record_version`; `search_contacts` does not return one. `add_contact` with a matching email therefore supplies the preview, but if no contact has that email any more, the same call adds a contact instead.

Results are `structuredContent`, repeated as JSON text, with `written` true only when this call updated the contact:

| `outcome` | Meaning | Other fields |
|---|---|---|
| `ENHANCED` | The contact's row was updated | `contact` (the eight fields, with the new `updated_at`), `changed_fields` (names, in worksheet order), `operation_id` (the journal entry) |
| `DUPLICATE_CONTACT` | The new email belongs to other contacts; nothing written or changed | `candidates`, in the same form as for `add_contact`. `proposed` is the target's value as the enhancement would have left it |

Failures are tool errors with a fixed message per code:

| Code | When | Extra field |
|---|---|---|
| `STALE_CONTACT` | The contact changed since the preview. Nothing written | |
| `CONTACT_NOT_FOUND` | No contact has the ID | `operation_id`, if the contact disappeared after the checks |
| `FILL_TARGET_POPULATED` | `fill_fields` names fields that hold a different value. Nothing written | `fields` (names only) |
| `REPLACE_TARGET_BLANK` | `replace_fields` names blank fields. Nothing written | `fields` (names only) |
| `NO_EFFECTIVE_CHANGES` | Every requested value equals the current one. Nothing written | |
| `WRITE_UNRESOLVED` | This update's outcome could not be established, or an earlier unresolved write blocks all writes until an operator resolves it. Do not repeat the call | `operation_id`, when this update was journaled |
| `VALIDATION_ERROR`, and the configuration, upstream and internal codes | As for `add_contact` | `operation_id`, when this update was journaled |

There is no idempotency key. After a timeout or lost response, read the contact again before doing anything else. Logging is as for `add_contact`. The tool only forwards to the Durable Object's `enhanceContact`; it never calls the repository. An edit made directly in the spreadsheet can still race with the update ([limits](#write-coordinator)).

Example arguments:

```json
{
  "contact_id": "…",
  "expected_record_version": "…",
  "fill_fields": { "phone": "+1 555 0100" },
  "replace_fields": { "company": "New Synthetic Ltd" },
  "confirm": true
}
```

## Write journal model

[`src/domain/journal/`](../../src/domain/journal/) defines the write coordinator's journal entries and their status rules ([ADR-004](decisions/ADR-004-durable-object-write-coordinator.md#persistent-minimal-journal)). It is the contract only, in pure TypeScript and Zod: no Durable Object storage, queue, Sheets call, reconciliation or resolution tooling. Storage, the queue and reconciliation belong to the [write coordinator](#write-coordinator); resolution tooling is not implemented.

**Entry.** One entry per write operation. Every entry has `operation_id` (lowercase UUID), `operation_type` (`add` or `enhance`), `status`, `contact_id`, `payload_hash`, `created_at`, `updated_at`, `attempt_count`, `observations` and `resolution`. An `add` entry also requires `idempotency_key` (lowercase UUID) and must not have an expected fingerprint. An `enhance` entry requires `expected_record_version`, the expected post-write fingerprint, and must not have an idempotency key. Unknown keys are rejected, so an entry cannot hold contact field values, credentials or tokens.

**Representation.** The schemas validate stored records and do not normalize.

- Hashes and fingerprints are SHA-256 as 64 lowercase hex digits, the `record_version` representation. The payload hash is computed by `hashAddPayload` ([below](#write-coordinator)).
- Timestamps are ISO 8601 UTC ending in `Z`, as for contacts. `updated_at`, observation times and the resolution time must not be before `created_at`, compared as instants.
- `attempt_count` is a non-negative integer.
- Text is trimmed, non-blank, free of control characters (line breaks are allowed in a resolution's `reason`) and bounded: operator ID and decision 200 characters, reason 2,000, observation summary 500 (`JOURNAL_TEXT_LIMITS`). These bounds are implementation choices, not approved input limits.

**Reconciliation observations** record what a re-read saw: `observed_at`, `contact_found`, `observed_record_version` (present exactly when the contact was found) and a short `summary`. They are diagnostics for the operator. They never change an entry's status, and they are a different shape from a resolution.

**Operator resolution record.** `operator_id`, `resolved_at`, `previous_status` (always `UNRESOLVED`), `new_status` (`SUCCEEDED` or `FAILED`), `decision`, `reason` and `responsibility_accepted`, which must be the literal `true`. All are required. `resolution` is `null` except on a `SUCCEEDED` or `FAILED` entry an operator resolved, and then its `new_status` equals the entry's status. `decision` is free text, as ADR-004 describes it by example only. The later [ADR-006](decisions/ADR-006-operator-journal-recovery.md#4-decisions-four-fixed-values) accepts four fixed values instead; the model does not enforce them yet, because `resolve` is not implemented.

**Status transitions.** `validateStatusTransition(from, to, resolution?)` is a pure function returning `{ ok: true }` or `{ ok: false, reason }`:

| From | To | Resolution |
|---|---|---|
| (new, `null`) | `PENDING` | must be absent |
| `PENDING` | `SUCCEEDED`, `FAILED`, `UNRESOLVED` | must be absent |
| `UNRESOLVED` | `SUCCEEDED`, `FAILED` | required, complete, `new_status` equal to the target |

Every other transition is refused. `SUCCEEDED` and `FAILED` are final (`FINAL_STATUS`), and no status moves to itself. A missing, incomplete or mismatched resolution is refused (`RESOLUTION_REQUIRED`, `RESOLUTION_INVALID`, `RESOLUTION_STATUS_MISMATCH`), and so is a resolution supplied for a coordinator transition (`RESOLUTION_NOT_PERMITTED`). An observation passed as a resolution is invalid. So an `UNRESOLVED` entry can never move automatically.

Retention and pruning, storage keys, the "never sent" record and the evidence rules for reconciliation are not part of this model. They belong to the [write coordinator](#write-coordinator).

## Write coordinator

Every application write goes through one Durable Object ([ADR-004](decisions/ADR-004-durable-object-write-coordinator.md)). Its logic is the Cloudflare-free `ContactWriteCoordinator` in [`src/application/writes/`](../../src/application/writes/), which uses the `ContactRepository` port and a `JournalStore` port. [`src/coordinator/`](../../src/coordinator/) adapts it to Cloudflare: the `WriteCoordinator` Durable Object class, the journal in the object's durable storage, and the object's identity. The object has two write methods, `addContact` and `enhanceContact`. The `add_contact` and `enhance_contact` MCP tools are their only callers: the Worker forwards each validated request to the object with `durableObjectContactWriter` ([`src/mcp/handler.ts`](../../src/mcp/handler.ts)). No other route or MCP tool reaches the object. Its read-only administrative methods are described under [journal administration](#journal-administration).

**Binding and identity.** `wrangler.jsonc` binds the class `WriteCoordinator` as `WRITE_COORDINATOR`, created by migration `v1` with SQLite-backed storage. `getWriteCoordinator` addresses the object named `JSON.stringify([spreadsheetId, sheetName])`, from validated configuration only: no version, deployment ID or timestamp. The class name, binding, namespace and naming scheme hold the journal, so changing any of them is a planned migration, not a routine edit. Changing the configured spreadsheet or worksheet addresses a different coordinator; an operator must first confirm the current one holds no `PENDING` or `UNRESOLVED` entry.

**Serialized execution.** An explicit FIFO queue (`SerialQueue`) runs one write's whole critical section at a time, including while its Sheets request is in flight. Runtime input gates are not relied on. A failing write releases the queue.

**One write, in order.** Inside the critical section the coordinator:

1. reads the whole journal from storage (nothing is cached in memory, so a reactivated object sees what an earlier one stored);
2. rejects the write with `WRITE_UNRESOLVED` if any entry is `UNRESOLVED`;
3. reconciles every `PENDING` entry, oldest first, and rejects the write with `WRITE_UNRESOLVED` unless each becomes `SUCCEEDED` or `FAILED`;
4. prunes eligible entries (see retention below);
5. applies the add or enhancement rules (below) to contacts it re-reads with `findAll`; a result decided here writes and journals nothing;
6. builds the canonical contact (for an add: derived ID, `created_at` from its clock, blank `updated_at`; for an enhancement: the plan's contact, `updated_at` from its clock), stores a `PENDING` entry with `attempt_count` 0 and waits until it is durable (`put` then `sync()`);
7. at the dispatch boundary, durably stores `attempt_count` 1, then calls `append` or `update` exactly once;
8. records `SUCCEEDED` for success, `FAILED` for a definite rejection (a repository error with `outcomeUnknown: false`), and for anything else (timeout, lost connection, 5xx, an unexpected error) reconciles immediately.

Every stored entry is validated with the [journal schema](#write-journal-model), and every status change with `validateStatusTransition`.

**Add rules** (`ContactWriteCoordinator.add`, rules in [`src/application/contacts/add-contact.ts`](../../src/application/contacts/add-contact.ts); FR-04, FR-08). The request is validated and normalized again with `addContactInputSchema`, because it crosses the Durable Object RPC boundary. In step 5:

- If a contact with the ID derived from the idempotency key exists, the add is decided by its payload. The comparison uses `canonicalAddPayload`, the input of the journaled payload hash, with `created_at` and `updated_at` taken from the stored row (the request cannot carry them), so it is true exactly when the five normalized editable fields are equal. Equal: `IDEMPOTENT_REPLAY` with the stored contact. Different: `IDEMPOTENCY_CONFLICT`.
- Otherwise, every contact whose email matches under `normalizeEmailForComparison` (trim and lowercase only) is returned as `DUPLICATE_CONTACT`, in worksheet order. Each candidate carries the stored contact, its `record_version` and, per field, `missing` (stored blank, value proposed), `equal`, `different` or `not_proposed` (no value proposed). A blank email matches nothing; phone numbers are not compared (phone-only duplicate detection is deferred).
- Otherwise the contact is appended (`CREATED`).

None of the first three outcomes appends, updates or journals anything. A retry of an add whose entry is `UNRESOLVED` returns `WRITE_UNRESOLVED`, like every write while an entry is unresolved; a retry whose interrupted `PENDING` entry reconciles to `SUCCEEDED` returns `IDEMPOTENT_REPLAY`. Google Sheets has no unique constraint, so this protects against this server's own concurrent and retried writes only, not against external editors.

**Enhancement rules** (`ContactWriteCoordinator.enhance`, planning in [`src/application/contacts/enhance-contact.ts`](../../src/application/contacts/enhance-contact.ts); FR-08). The request is validated again with `enhanceContactInputSchema`. In step 5, in this order:

- No contact has the target ID: `CONTACT_NOT_FOUND`.
- The target's current `record_version` is not `expected_record_version`: `STALE_CONTACT`. A fresh preview is needed.
- `planEnhancement` rejects the request against the current values: `FILL_TARGET_POPULATED` or `REPLACE_TARGET_BLANK` with the fields, or `NO_EFFECTIVE_CHANGES`.
- The email changes to one that other contacts have (trim and lowercase only): `DUPLICATE_CONTACT` with every such contact, in the same candidate form as for an add ([owner decision](https://github.com/ashishpadave/google-sheets-mcp/issues/43#issuecomment-7982469304)). An unchanged email is not checked, so a contact that already shares its email can still be enhanced.
- Otherwise the target's row is updated (`ENHANCED`, with the contact as written and `changed_fields`).

None of the rejections updates or journals anything. **External edits can still race with an enhancement.** Google Sheets has no row-level compare-and-swap. The update writes all eight cells (`contact_id` and `created_at` unchanged), so an edit made in the spreadsheet after the `record_version` check is overwritten, and rows moved after the repository located the target can misdirect the write. The check narrows this window; it does not make the update transactional.

**Reconciliation** only reads the sheet; an ambiguous write is never sent again.

| Entry | Evidence | Status |
|---|---|---|
| `attempt_count` 0 | Durable record that the request was never sent (no read needed) | `FAILED` |
| Add | Row with the expected `contact_id` whose `hashAddPayload` equals the journaled `payload_hash` | `SUCCEEDED` |
| Add | Row absent, or present with a different payload | `UNRESOLVED` |
| Enhance | Target's `record_version` equals `expected_record_version` | `SUCCEEDED` |
| Enhance | Anything else, including a missing target | `UNRESOLVED` |
| Any | The reconciliation read itself fails | stays `PENDING`; the write is rejected with `WRITE_UNRESOLVED` and reconciliation runs again before the next write (owner decision on PR #38) |

Absence is never evidence of failure. A failed read is not the same as insufficient evidence: it gathers no evidence at all, so the entry stays `PENDING` (which blocks writes just as `UNRESOLVED` does) rather than becoming `UNRESOLVED`, which only an operator can clear. A read that succeeds but cannot establish success always gives `UNRESOLVED`. Each reconciliation read is recorded as an observation (whether the contact was found, its `record_version`, a fixed summary). `attempt_count` 1 means the request may have been sent: the repository can still refuse before sending (for example on a header check), but an interrupted coordinator cannot tell, so such an entry can only become `SUCCEEDED` or `UNRESOLVED`.

**Payload hash.** `hashAddPayload` is SHA-256 (64 lowercase hex digits) of `JSON.stringify` of the eight worksheet columns of the contact exactly as it is written, in column order, for adds and enhancements alike. For an enhancement it is an audit value: reconciliation uses `expected_record_version`. It is unkeyed, as ADR-004 specifies, so it is not a secrecy mechanism: someone holding the journal could confirm an exact guess of every field value. The journal holds identifiers, hashes, timestamps and fixed text only.

**Blocking.** While any entry is `UNRESOLVED`, every write is rejected with `WRITE_UNRESOLVED`, whatever contact it targets. Automatic processing never changes, expires, prunes or clears an `UNRESOLVED` entry, and the block survives eviction and restart because the journal is in durable storage. An entry the store cannot read is reported and never skipped or deleted, so writes stay blocked (`INTERNAL_ERROR`). There is no way to resolve an entry yet: operator `resolve` is an accepted design ([ADR-006](decisions/ADR-006-operator-journal-recovery.md)) that is not implemented and is deferred. Reads, including `search_contacts`, do not touch the coordinator.

**Retention** (owner-approved on PR #38). Only automatic `SUCCEEDED` and `FAILED` entries (no operator resolution) are pruned, once their `updated_at` is at least 30 days old (`JOURNAL_RETENTION_MS`). `PENDING`, `UNRESOLVED` and operator-resolved entries are never pruned, whatever their age. Pruning runs inside the write critical section, only after the `UNRESOLVED` check and `PENDING` reconciliation have let the write proceed, and before the new `PENDING` entry is stored. A blocked write prunes nothing, and there is no alarm or background job. Each write makes one `storage.delete` of at most 128 eligible keys, oldest first (`JOURNAL_PRUNE_BATCH_LIMIT`, the limit Cloudflare documents for one call), followed by `sync()`. An unreadable entry still blocks writes and is never deleted. Add idempotency does not depend on the journal.

**Verified on Cloudflare, with limits.** On a separate test Worker, an interrupted add stayed in the journal, was not sent again, and blocked all writes. The block was observed to survive a redeployment and an idle period ([results](../deployment/journal-persistence-verification.md)). Two things are inferred, not directly verified: that the journal persists in the demonstration Worker's own namespace, and that the object was evicted while idle. Local tests cover eviction and abort in `workerd`.

## Journal administration

**Implemented: `list` and `inspect`, read-only.** The local operator tool in [`admin/`](../../admin/) calls `JournalAdmin`, an RPC-only entrypoint with no HTTP surface, and the Durable Object checks the operator's signature on every request that reads the journal. They were verified on the isolated test Worker only. They are disabled there again, and are not deployed to the demonstration Worker. See [journal administration](../deployment/journal-administration.md).

**Accepted design, not implemented: `resolve` and `export`.** See [ADR-006](decisions/ADR-006-operator-journal-recovery.md) and the [journal recovery design](journal-recovery-design.md). Until they exist, a permanently unresolved entry may need manual intervention outside the application before writes can resume.

## Consistency boundaries

- **Google Sheets is not transactional.** It has no transactional writes, unique constraints or row-level compare-and-swap. The coordinator reduces the consistency risks; it does not remove them.
- **Only this server's writes are coordinated.** Edits made directly in the spreadsheet can race with them.
- **An ambiguous write is never sent again.** It may still complete after reconciliation, and if its outcome cannot be established it blocks every later write.
- **In-memory state is per isolate.** The token cache, worksheet check and rate limit are not shared between isolates. Correctness does not depend on the caches, and the [rate limit](../development/local-development.md#rate-limit) is not global.

[ADR-003](decisions/ADR-003-google-sheets-consistency.md) and [ADR-004](decisions/ADR-004-durable-object-write-coordinator.md#residual-consistency-risks) describe these risks in full.
