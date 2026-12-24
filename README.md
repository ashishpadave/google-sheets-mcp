# Google Sheets CRM MCP

A model-independent Model Context Protocol (MCP) server that exposes a small, controlled set of contact-management operations backed by a designated Google Sheet.

**Project status:** MVP 0.1 requirements approved; TypeScript/Cloudflare Workers architecture approved 2026-12-22. Implementation has started: the Worker foundation, a stateless MCP endpoint, configuration validation, Google service-account authentication, the contact domain model, the Google Sheets repository adapter, the write journal model and the write coordinator Durable Object are in place. All three CRM tools are implemented: read-only `search_contacts`, and `add_contact` and `enhance_contact` through the write coordinator (see [Development](#development)). Every request to the MCP endpoint needs the configured bearer token (see [Endpoint authentication](#endpoint-authentication)). The Worker is [deployed](#deployment) with synthetic data only.

> Independent portfolio demonstration; not a client engagement.

## Problem

Small teams often maintain contact records in Google Sheets. This project explores a controlled MCP interface that lets an MCP-compatible AI client search contacts, add contacts and propose user-confirmed enrichment without granting unrestricted spreadsheet access.

## MVP capabilities

- `search_contacts` (implemented): case-insensitive partial search across name, email, phone and company.
- `add_contact` (implemented): validate and add a contact; detect matching email addresses and return candidates/comparison details rather than silently merging.
- `enhance_contact` (implemented): update an explicitly selected existing contact only after user confirmation, filling blank fields by default and requiring explicit selection to replace populated values.
- Restrict access to one configured spreadsheet and worksheet.
- Require bearer-token authentication at the remote MCP endpoint (implemented).
- Keep the MCP server independent of any particular AI model or vendor.

## Technology and architecture

The owner approved the following stack on 2026-12-22 ([ADR-005](docs/architecture/decisions/ADR-005-typescript-cloudflare-workers.md)). It replaces the original Node.js/Docker design and the interim Python Workers direction.

- TypeScript on Cloudflare Workers.
- Official MCP TypeScript SDK over Streamable HTTP (stateless).
- Zod input validation.
- Bearer-token authentication at the MCP endpoint.
- Google Sheets API called with `fetch`; service-account authentication using Web Crypto.
- One Durable Object that coordinates all writes ([ADR-004](docs/architecture/decisions/ADR-004-durable-object-write-coordinator.md)).
- Local development with Wrangler on the Workers runtime.

```text
MCP-compatible AI client
        |
        | HTTPS / MCP Streamable HTTP
        v
Cloudflare Worker ---------------- search_contacts (read) ----> Google Sheets API
        |                                                            ^
        | add_contact / enhance_contact                              |
        v                                                            |
Write Coordinator Durable Object (one instance) -- serialized writes +
  (write queue + minimal journal)
```

The Worker reads Google Sheets directly. Writes go through the single Durable Object, which runs them one at a time, journals each write's intent and outcome, and reconciles ambiguous results instead of retrying them. Contact data stays in Google Sheets. The Durable Object is not a CRM database.

**Consistency limits.** Google Sheets provides no transactional writes and no row-level compare-and-swap. A delayed write may complete after reconciliation, and edits made directly in the spreadsheet are outside the coordinator's control. The design reduces consistency risks; it does not eliminate them and makes no transactional guarantee.

No Docker deployment, PostgreSQL, Redis, Cloudflare Tunnel or Caddy is used.

## Security and demonstration data

- MCP bearer token stored as a Cloudflare secret.
- Google service-account credentials stored as Worker secrets (a git-ignored `.dev.vars` file locally); never committed.
- Share only the demonstration spreadsheet with the service account.
- Spreadsheet ID and worksheet name are fixed server-side configuration.
- Public demonstrations use synthetic contact records.
- No LLM API key is required by the MCP server. The AI host/client supplies model interaction.

## Development

Everything below runs locally. No Cloudflare account is needed. The tests need no Google credentials or network access, and `npm run dev` starts without them. `/mcp` needs a valid `MCP_BEARER_TOKEN` in the [configuration](#configuration) and rejects every request without one. The Google values are read only by a tool call; without them, the call returns a `CONFIGURATION_ERROR` tool error.

### Prerequisites

- **Node.js 24 LTS.** The exact version is in [`.nvmrc`](.nvmrc) (`nvm use` picks it up). `package.json` requires `^24.0.0`, and [`.npmrc`](.npmrc) sets `engine-strict`, so other Node versions are refused. Vitest 5 does not support Node 23.
- **npm**, the version bundled with Node 24.
- Wrangler, TypeScript and Vitest are installed as project dependencies. Nothing needs to be installed globally.

### Install

```sh
npm ci
```

`npm ci` installs exactly what the committed `package-lock.json` records. Versions are pinned exactly. Package install scripts are disabled (`ignore-scripts=true`); the tooling does not need them.

### Run locally

```sh
npm run dev
```

This starts the Worker under `wrangler dev` on the local Workers runtime (`workerd`) at <http://localhost:8787>.

| Route | Behaviour |
|---|---|
| `GET /health` | `200 {"status":"ok"}`. No authentication. Calls no external service |
| `POST /mcp` | MCP Streamable HTTP endpoint, stateless. Requires the [bearer token](#endpoint-authentication). Serves the [`search_contacts`, `add_contact` and `enhance_contact`](#mcp-tools) tools |
| anything else | `404` with a JSON error |

Check it with an MCP client such as MCP Inspector (Streamable HTTP, URL `http://localhost:8787/mcp`, header `Authorization: Bearer <token>`), or with curl:

```sh
read -rs MCP_TOKEN   # paste the MCP_BEARER_TOKEN value from .dev.vars, then press Enter
curl -s http://localhost:8787/mcp \
  -H "authorization: Bearer $MCP_TOKEN" \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"curl","version":"0"}}}'
```

**How the MCP endpoint works.** It uses the official SDK's `createMcpHandler` and builds a new server instance for every request, so no session or protocol state is kept between requests.

- Clients on protocol revision 2026-07-28 are served without an initialization handshake.
- 2025-era clients send `initialize` and are served by the SDK's stateless fallback. No `Mcp-Session-Id` is issued, and authenticated `GET` and `DELETE` requests return `405`.
- Request bodies are limited to 32 KiB.
- JSON-RPC batches are not supported. A `POST` whose body is a JSON array, of any length, is refused before the SDK sees it, and none of its messages runs. The answer is `400` with this body:

  ```json
  {"error":{"code":"BATCH_NOT_SUPPORTED","message":"JSON-RPC batches are not supported. Send one message per request."}}
  ```

  Authentication (`401`) and the rate limit (`429`) are checked first, and a body over 32 KiB is answered with `413`.

### Endpoint authentication

Every request to `/mcp`, whatever its method, must send `Authorization: Bearer <MCP_BEARER_TOKEN>` (ADR-002, FR-05). [`src/http/authentication.ts`](src/http/authentication.ts) checks it before any MCP handling, so an unauthenticated caller can neither discover nor call a tool.

| Request or configuration | Answer |
|---|---|
| Header missing, malformed or with the wrong token | `401`, `WWW-Authenticate: Bearer`, code `UNAUTHENTICATED`. The answer is the same in each case |
| `MCP_BEARER_TOKEN` missing or invalid on the server | `500`, code `CONFIGURATION_ERROR`, for every request. One log line names the variable, never its value |
| Correct token | Handled by the MCP endpoint, within the [rate limit](#rate-limit) |

- The SHA-256 digests of the two tokens are compared with the Workers runtime's `crypto.subtle.timingSafeEqual`, so timing reveals neither the token's length nor how much of it matched.
- Tokens and `Authorization` headers are never logged or returned. A token in the URL is not accepted.
- **One shared token gives access to all three tools, including the writes.** It does not identify a user. There is no origin check yet, so keep `wrangler dev` on localhost.

#### Rotating the token

Rotate the token on a schedule that suits you, and at once if it may have leaked. Only one token is valid at a time, so clients are rejected from the moment the server changes until they are given the new token.

1. **Generate** a new random token: `node -e "console.log(crypto.randomBytes(32).toString('base64url'))"`. Do not put it in a command line, an issue, a PR or a log.
2. **Update the secret.**
   - Local: replace `MCP_BEARER_TOKEN` in `.dev.vars`.
   - Deployed Worker: run `npx wrangler secret put MCP_BEARER_TOKEN` and paste the token at the prompt.
3. **Restart or redeploy.** Locally, stop and restart `npm run dev`. `wrangler secret put` creates and deploys a new Worker version itself. If you use gradual deployments, run `npx wrangler versions secret put MCP_BEARER_TOKEN` instead and deploy that version to 100% of traffic.
4. **Update the clients** with the new token.
5. **Verify both tokens** with the check below: the new one must give `200` and the old one `401`. If the old token still works, the old version is still running: repeat step 3.

```sh
check() {   # paste a token, then press Enter; prints the HTTP status
  read -rs TOKEN
  curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8787/mcp \
    -H "authorization: Bearer $TOKEN" \
    -H 'content-type: application/json' \
    -H 'accept: application/json, text/event-stream' \
    -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"curl","version":"0"}}}'
  unset TOKEN
}
check   # new token: 200
check   # old token: 401
```

### Rate limit

Authenticated requests to `/mcp` are limited to **60 per minute with a burst of 10**, per bearer token and Workers isolate ([`src/http/rate-limit.ts`](src/http/rate-limit.ts)).

- **Accounting.** A token bucket holds 10 permits and regains one every second. Ten requests may arrive at once, then one per second; at most 70 are admitted in any 60 seconds.
- **What counts.** Every authenticated HTTP request takes one permit, whatever its method or result. This includes `initialize`, notifications and `tools/list`, so connecting uses part of the burst. A refused batch also takes one. Since batches are refused, one permit allows at most one tool call. Requests answered `401`, `500` for a missing or invalid `MCP_BEARER_TOKEN`, or `429` take none, and neither does `/health`.
- **Over the limit.** The answer is `429` with code `RATE_LIMITED`. `Retry-After` gives the whole seconds until a request will be admitted, if no other request takes that permit first. The request never reaches a tool, so it is safe to send again.
- **Token handling.** Authentication runs first and does not depend on the limit. The limiter keeps only the SHA-256 digest of the accepted token, in memory, and logs nothing.

Limitations:

- **It is not a global limit.** Each isolate counts separately and starts again when Cloudflare evicts it, so a client served by several isolates can exceed 60 per minute. It is a safeguard for the demonstration, not protection against abuse.
- **Unauthenticated requests are not limited.** They are rejected before any MCP handling, but still use the Worker's request quota.

### Configuration

The Worker reads four values. Locally they live in `.dev.vars`, which Git ignores; in a deployment the two credentials are Worker secrets and the two Google Sheets values are Worker variables ([deployment guide](docs/deployment/cloudflare-deployment.md#3-variables-and-secrets)). Never commit them, and never put them in `wrangler.jsonc`.

| Variable | Holds | Validation |
|---|---|---|
| `GOOGLE_SERVICE_ACCOUNT_JSON` | The service account's JSON key file, unchanged | JSON object; `type` is `service_account`; `client_email` is a `*.gserviceaccount.com` address; `private_key` is an unencrypted PKCS#8 PEM. Other fields are ignored, including `token_uri`: the token endpoint is fixed in code |
| `GOOGLE_SPREADSHEET_ID` | The spreadsheet ID from its URL | 20–128 letters, digits, `-` or `_` |
| `GOOGLE_SHEET_NAME` | The worksheet (tab) title | 1–100 printable characters, not only spaces |
| `MCP_BEARER_TOKEN` | The MCP endpoint's bearer token | 32–512 characters from `A–Z a–z 0–9 - . _ ~ + /`, optionally ending in `=`. The placeholder in `.dev.vars.example` is too short on purpose, so it is never accepted |

**Service-account secret format.** One secret, `GOOGLE_SERVICE_ACCOUNT_JSON`, holds the key file exactly as Google issues it. Separate email and private-key secrets are not supported. A typical key file is about 2.3 KB, within Cloudflare's 5 KB limit for one secret.

Set up locally:

1. Copy [`.dev.vars.example`](.dev.vars.example) to `.dev.vars`.
2. Replace `GOOGLE_SERVICE_ACCOUNT_JSON` with the contents of your key file, keeping the **single quotes** around it. The JSON may stay on several lines. Double quotes do not work: `.dev.vars` would turn the key's `\n` escapes into real line breaks, which JSON does not allow.
3. Keep the downloaded key file outside the repository, and share only the demonstration spreadsheet with the service account.
4. Fill in the spreadsheet ID, the sheet name and a bearer token of at least 32 random characters, for example from `node -e "console.log(crypto.randomBytes(32).toString('base64url'))"`.

**How configuration is validated.** Authentication validates `MCP_BEARER_TOKEN` on every `/mcp` request, independently of the Google values. A Worker has no startup phase, so `getConfig(env)` in [`src/config/config.ts`](src/config/config.ts) validates the values the first time they are needed and caches the result for that `env`. Missing or malformed values raise a `ConfigurationError` (`code: "CONFIGURATION_ERROR"`) that lists every problem by variable name. The error never contains a configured value, so it is safe to log.

### Google service-account authentication

[`src/google/`](src/google/) obtains a Google access token without any Google client library or Node.js API:

1. **Sign.** The `private_key` is imported with Web Crypto as a non-extractable RSASSA-PKCS1-v1_5 SHA-256 key. The JWT assertion carries `iss` (the service-account email), `scope` (`https://www.googleapis.com/auth/spreadsheets`), `aud` (`https://oauth2.googleapis.com/token`), `iat` and `exp` (one hour later), and is signed RS256.
2. **Exchange.** One `fetch` POST of the assertion as a JWT-bearer grant to Google's token endpoint. The response must contain a non-empty `access_token`, `token_type` `Bearer` and a positive integer `expires_in`; expiry counts from when the request was sent. Redirects are not followed.
3. **Time limit and retries.** Each exchange, signing included, has the approved 10-second Google API timeout. There is no retry inside the exchange: the Sheets adapter's bounded read-retry policy would otherwise multiply attempts. A failed exchange is not cached, so the next call starts a new one.
4. **Cache.** Each isolate keeps one token per service account in memory (`getIsolateAccessTokenProvider`) and reuses it until 5 minutes before it expires. Concurrent callers in the isolate share one in-flight exchange. The cache is an optimisation only: an evicted isolate, or another isolate, simply obtains its own token.

Failures raise a `GoogleAuthError`, with a `code` from the architecture's error model (`CONFIGURATION_ERROR`, `UPSTREAM_RATE_LIMITED`, `UPSTREAM_TIMEOUT` or `UPSTREAM_UNAVAILABLE`) and a more specific `reason`. Messages are fixed text. Credentials, private keys, assertions, access tokens and Google's error descriptions are never logged or included; only a known OAuth error name such as `invalid_grant` is kept.

**Cross-request sharing in `workerd`.** The Python spike found that a Worker request cannot safely wait on I/O that belongs to another request ([findings](docs/architecture/evidence/technical-findings.md#cpython-and-workerd-differences)). The shared exchange therefore resolves to plain values only, with the response body read by the request that sent it. Each caller waits under its own deadline. An exchange still unfinished at its deadline, for example because the request that started it was cancelled, is abandoned and the next caller starts a new one. The `auth-integration` test confirms that separate concurrent Worker requests in one local isolate share the exchange without cross-request errors. Behaviour across isolates, eviction and Cloudflare's production runtime needs a deployed environment (validation plan GS-04).

### Contact domain

[`src/domain/contacts/`](src/domain/contacts/) holds the contact model and the rules every later operation and repository relies on. It is pure TypeScript and depends only on Zod and `uuid`: no Google Sheets, MCP transport, Durable Objects or persistence. A Biome `noRestrictedImports` rule on `src/domain/` fails the lint if anything else is imported.

- **Model.** A `Contact` has `contact_id`, `name`, `email`, `phone`, `company`, `notes`, `created_at` and `updated_at`, all strings. An absent optional value is `""`, as in the worksheet; `updated_at` is `""` until the contact is first modified. `contact_id`, `created_at` and `updated_at` are server-managed. `record_version` is derived, not stored.
- **Normalization.** Surrounding whitespace is trimmed from every field, and email is lowercased. Internal whitespace, phone punctuation and the text of names and companies are kept as entered (no reformatting, transliteration or Unicode normalization). Normalization is idempotent.
- **Validation.** Zod schemas for a stored contact (`contactSchema`, which requires already-normalized values), `add_contact` input (`addContactInputSchema`), enhancement field values (`contactEnhancementFieldsSchema`) and idempotency keys. Input schemas normalize first, then check the [approved limits](docs/requirements/operational-limits.md#1-input-limits), counted in Unicode characters after trimming. Name is required, and email or phone is required. Email syntax is checked with Zod's email pattern, which accepts ASCII addresses only. Control characters (Unicode category Cc) are rejected, except tab, line feed and carriage return inside notes. Unknown keys, including `contact_id`, `created_at`, `updated_at` and `record_version`, are rejected. An enhancement value must be non-blank: clearing a field is not an enhancement.
- **Duplicate email comparison.** `normalizeEmailForComparison` trims and lowercases only. Dots, plus-addressing and provider-specific rules are left alone (FR-08).
- **Contact IDs.** `deriveContactId(idempotencyKey)` returns the UUID v5 of the idempotency key (lowercase text form) in the application namespace **`9b2ded98-2489-4f9a-93de-83818c7a0a9f`** (`CONTACT_ID_NAMESPACE`). This value must never change: stored IDs were derived with it, and a retried add must derive the same ID to find a contact it already appended (ADR-003).
- **Record version.** `generateRecordVersion(contact)` is SHA-256, as 64 lowercase hex digits, of the UTF-8 bytes of `JSON.stringify` over `contact_id`, `name`, `email`, `phone`, `company`, `notes`, `updated_at`, in that order ([operational limits, section 5](docs/requirements/operational-limits.md#5-record-version-fingerprint)). `created_at`, row numbers and formatting are excluded. It detects stale previews; it is not an authorization credential.

### Google Sheets contact repository

Application code reaches contacts only through the `ContactRepository` port in [`src/application/contacts/`](src/application/contacts/contact-repository.ts): `findAll`, `findById`, `append` and `update`. The port carries no Google types, ranges or row numbers, and a Biome rule stops `src/application/` from importing Google, Sheets or transport code. [`src/sheets/`](src/sheets/) implements it against the Sheets API v4 with `fetch`; no Google client library is used. `search_contacts` reads through `findAll`. Only the [write coordinator](#write-coordinator) calls `append` and `update`; `add_contact` and `enhance_contact` reach it through the Durable Object, never the repository.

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

### MCP tools

**`search_contacts`** (read-only). It finds contacts whose name, email, phone or company contains the query, ignoring case. Notes are not searched.

| Argument | Rules |
|---|---|
| `query` | Required string. It is trimmed and must then be 1–200 characters. Inner spaces and punctuation are kept |
| `limit` | Optional integer from 1 to 100. Default 20 |

Any other argument is rejected, so a caller cannot choose a spreadsheet, worksheet or range. The result is `{ "contacts": [...], "count": n }`, as `structuredContent` and as JSON text. Contacts keep worksheet order and hold exactly the eight documented fields. No match is a valid empty result. The search reads the whole worksheet through the repository, at most 5,000 contacts, and filters in [`src/application/contacts/search-contacts.ts`](src/application/contacts/search-contacts.ts). A worksheet over capacity, or one with a malformed row, fails the call rather than returning partial results.

Failures are tool errors (`isError: true`) with the text `{"error":{"code":"…","message":"…"}}`. The code comes from the [architecture's error model](docs/architecture/architecture.md#10-error-model), and the message is fixed text. Invalid arguments are rejected by the MCP SDK before the tool runs, and the message names the rule, not the value. Each failure logs one line holding the tool, code and repository reason, never contact data, credentials or configured values.

The tool receives the repository from `getIsolateContactRepository(getConfig(env))`, so only the configured spreadsheet and worksheet are used. Configuration is resolved when the tool is called, so discovery works without it. To try it with a synthetic spreadsheet in MCP Inspector or Claude Desktop, see the [search demo](docs/demo/search-contacts-demo.md).

**`add_contact`** (writes, through the [write coordinator](#write-coordinator)). It adds one contact, unless the idempotency key was already used or contacts with the same email exist.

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

The tool only forwards: the Worker builds the coordinator address from validated configuration and calls the Durable Object's `addContact`, which re-validates the input and runs the idempotency check, the duplicate check and the journaled append in its serialized critical section ([ADR-004](docs/architecture/decisions/ADR-004-durable-object-write-coordinator.md)). The tool module never calls the repository. `search_contacts` keeps its direct read path and never touches the coordinator.

Example invocation, with `npm run dev` running and `.dev.vars` pointing at a synthetic spreadsheet shared with the service account as **Editor** (MCP Inspector CLI, as in the [search demo](docs/demo/search-contacts-demo.md)). The [add_contact demo](docs/demo/add-contact-demo.md#3-mcp-client-demonstration) runs it against a separate `AddDemo` tab, so the search seed stays unchanged:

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

**`enhance_contact`** (writes, through the [write coordinator](#write-coordinator)). It updates one existing contact with changes the user has approved.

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

### Write journal model

[`src/domain/journal/`](src/domain/journal/) defines the write coordinator's journal entries and their status rules ([ADR-004](docs/architecture/decisions/ADR-004-durable-object-write-coordinator.md#persistent-minimal-journal)). It is the contract only, in pure TypeScript and Zod: no Durable Object storage, queue, Sheets call, reconciliation or resolution tooling. Those arrive with the write coordinator.

**Entry.** One entry per write operation. Every entry has `operation_id` (lowercase UUID), `operation_type` (`add` or `enhance`), `status`, `contact_id`, `payload_hash`, `created_at`, `updated_at`, `attempt_count`, `observations` and `resolution`. An `add` entry also requires `idempotency_key` (lowercase UUID) and must not have an expected fingerprint. An `enhance` entry requires `expected_record_version`, the expected post-write fingerprint, and must not have an idempotency key. Unknown keys are rejected, so an entry cannot hold contact field values, credentials or tokens.

**Representation.** The schemas validate stored records and do not normalize.

- Hashes and fingerprints are SHA-256 as 64 lowercase hex digits, the `record_version` representation. The payload hash is computed by `hashAddPayload` ([below](#write-coordinator)).
- Timestamps are ISO 8601 UTC ending in `Z`, as for contacts. `updated_at`, observation times and the resolution time must not be before `created_at`, compared as instants.
- `attempt_count` is a non-negative integer.
- Text is trimmed, non-blank, free of control characters (line breaks are allowed in a resolution's `reason`) and bounded: operator ID and decision 200 characters, reason 2,000, observation summary 500 (`JOURNAL_TEXT_LIMITS`). These bounds are implementation choices, not approved input limits.

**Reconciliation observations** record what a re-read saw: `observed_at`, `contact_found`, `observed_record_version` (present exactly when the contact was found) and a short `summary`. They are diagnostics for the operator. They never change an entry's status, and they are a different shape from a resolution.

**Operator resolution record.** `operator_id`, `resolved_at`, `previous_status` (always `UNRESOLVED`), `new_status` (`SUCCEEDED` or `FAILED`), `decision`, `reason` and `responsibility_accepted`, which must be the literal `true`. All are required. `resolution` is `null` except on a `SUCCEEDED` or `FAILED` entry an operator resolved, and then its `new_status` equals the entry's status. `decision` is free text, as ADR-004 describes it by example only.

**Status transitions.** `validateStatusTransition(from, to, resolution?)` is a pure function returning `{ ok: true }` or `{ ok: false, reason }`:

| From | To | Resolution |
|---|---|---|
| (new, `null`) | `PENDING` | must be absent |
| `PENDING` | `SUCCEEDED`, `FAILED`, `UNRESOLVED` | must be absent |
| `UNRESOLVED` | `SUCCEEDED`, `FAILED` | required, complete, `new_status` equal to the target |

Every other transition is refused. `SUCCEEDED` and `FAILED` are final (`FINAL_STATUS`), and no status moves to itself. A missing, incomplete or mismatched resolution is refused (`RESOLUTION_REQUIRED`, `RESOLUTION_INVALID`, `RESOLUTION_STATUS_MISMATCH`), and so is a resolution supplied for a coordinator transition (`RESOLUTION_NOT_PERMITTED`). An observation passed as a resolution is invalid. So an `UNRESOLVED` entry can never move automatically.

Retention and pruning, storage keys, the "never sent" record and the evidence rules for reconciliation are not part of this model. They belong to the [write coordinator](#write-coordinator).

### Write coordinator

Every application write goes through one Durable Object ([ADR-004](docs/architecture/decisions/ADR-004-durable-object-write-coordinator.md)). Its logic is the Cloudflare-free `ContactWriteCoordinator` in [`src/application/writes/`](src/application/writes/), which uses the `ContactRepository` port and a `JournalStore` port. [`src/coordinator/`](src/coordinator/) adapts it to Cloudflare: the `WriteCoordinator` Durable Object class, the journal in the object's durable storage, and the object's identity. The object has two methods, `addContact` and `enhanceContact`. The `add_contact` and `enhance_contact` MCP tools are the only callers: the Worker forwards each validated request to the object with `durableObjectContactWriter` ([`src/mcp/handler.ts`](src/mcp/handler.ts)). No route or administrative method reaches the object.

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

Every stored entry is validated with the M3.1 journal schema, and every status change with `validateStatusTransition`.

**Add rules** (`ContactWriteCoordinator.add`, rules in [`src/application/contacts/add-contact.ts`](src/application/contacts/add-contact.ts); FR-04, FR-08). The request is validated and normalized again with `addContactInputSchema`, because it crosses the Durable Object RPC boundary. In step 5:

- If a contact with the ID derived from the idempotency key exists, the add is decided by its payload. The comparison uses `canonicalAddPayload`, the input of the journaled payload hash, with `created_at` and `updated_at` taken from the stored row (the request cannot carry them), so it is true exactly when the five normalized editable fields are equal. Equal: `IDEMPOTENT_REPLAY` with the stored contact. Different: `IDEMPOTENCY_CONFLICT`.
- Otherwise, every contact whose email matches under `normalizeEmailForComparison` (trim and lowercase only) is returned as `DUPLICATE_CONTACT`, in worksheet order. Each candidate carries the stored contact, its `record_version` and, per field, `missing` (stored blank, value proposed), `equal`, `different` or `not_proposed` (no value proposed). A blank email matches nothing; phone numbers are not compared (phone-only duplicate detection is deferred).
- Otherwise the contact is appended (`CREATED`).

None of the first three outcomes appends, updates or journals anything. A retry of an add whose entry is `UNRESOLVED` returns `WRITE_UNRESOLVED`, like every write while an entry is unresolved; a retry whose interrupted `PENDING` entry reconciles to `SUCCEEDED` returns `IDEMPOTENT_REPLAY`. Google Sheets has no unique constraint, so this protects against this server's own concurrent and retried writes only, not against external editors.

**Enhancement rules** (`ContactWriteCoordinator.enhance`, planning in [`src/application/contacts/enhance-contact.ts`](src/application/contacts/enhance-contact.ts); FR-08). The request is validated again with `enhanceContactInputSchema`. In step 5, in this order:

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

**Blocking.** While any entry is `UNRESOLVED`, every write is rejected with `WRITE_UNRESOLVED`, whatever contact it targets. Automatic processing never changes, expires, prunes or clears an `UNRESOLVED` entry, and the block survives eviction and restart because the journal is in durable storage. An entry the store cannot read is reported and never skipped or deleted, so writes stay blocked (`INTERNAL_ERROR`). There is no way to resolve an entry yet: the restricted administrative mechanism is Milestone 2 work. Reads, including `search_contacts`, do not touch the coordinator.

**Retention** (owner-approved on PR #38). Only automatic `SUCCEEDED` and `FAILED` entries (no operator resolution) are pruned, once their `updated_at` is at least 30 days old (`JOURNAL_RETENTION_MS`). `PENDING`, `UNRESOLVED` and operator-resolved entries are never pruned, whatever their age. Pruning runs inside the write critical section, only after the `UNRESOLVED` check and `PENDING` reconciliation have let the write proceed, and before the new `PENDING` entry is stored. A blocked write prunes nothing, and there is no alarm or background job. Each write makes one `storage.delete` of at most 128 eligible keys, oldest first (`JOURNAL_PRUNE_BATCH_LIMIT`, the limit Cloudflare documents for one call), followed by `sync()`. An unreadable entry still blocks writes and is never deleted. Add idempotency does not depend on the journal.

**Verified on Cloudflare, with limits.** On a separate test Worker, an interrupted add stayed in the journal, was not sent again, and blocked all writes. The block was observed to survive a redeployment and an idle period ([results](docs/deployment/journal-persistence-verification.md)). Two things are inferred, not directly verified: that the journal persists in the demonstration Worker's own namespace, and that the object was evicted while idle. Local tests cover eviction and abort in `workerd`.

### Test and check

```sh
npm test            # Vitest, running inside workerd
npm run typecheck   # strict TypeScript: Worker code, tests and tooling
npm run lint        # Biome lint (recommended rules)
npm run format      # apply Biome formatting; format:check only verifies
npm run check       # generated types up to date + format:check + lint + typecheck + tests
npm run deploy:check  # bundle and validate the deployment configuration (dry run); uploads nothing
npm run test:live   # live Google Sheets checks (search, add, enhance); need .dev.vars (not part of check)
```

- Tests run inside the Workers runtime through [`@cloudflare/vitest-plugin`](https://developers.cloudflare.com/workers/testing/vitest-integration/), configured from `wrangler.jsonc`. They call the Worker's own `fetch` handler, and the MCP tests drive it with the official MCP client on both protocol paths. They need no credentials or network access. Wrangler loads a local `.dev.vars` even into tests, so [`vitest.config.ts`](vitest.config.ts) blanks the Google configuration, binds a synthetic bearer token and answers every outbound `fetch` with an error. Local credentials therefore never reach the ordinary suite.
- Endpoint authentication tests ([`test/http-authentication.test.ts`](test/http-authentication.test.ts)) cover missing, malformed and incorrect credentials for every tool and HTTP method, with no Google or coordinator call; a missing or invalid configured token; discovery and invocation of all three tools with the correct token on both protocol eras; the constant-time comparison; and that no token reaches a response or a log line.
- `add_contact` MCP tests ([`test/mcp/add-contact-tool.test.ts`](test/mcp/add-contact-tool.test.ts)) cover discovery and invocation on both protocol eras, every invalid-input class (including unknown and server-managed fields), creation, idempotent replay, duplicate candidates and previews, and the mapping of `IDEMPOTENCY_CONFLICT`, `WRITE_UNRESOLVED`, upstream, configuration and internal failures. They run the real coordinator logic over an in-memory journal and sheet, once over the Sheets adapter (one append, search still on its read path), and once against the real Durable Object to show the add reaches it. They also check that no contact value, token or error message reaches a result or a log line.
- `search_contacts` tests cover the application service ([`test/application/`](test/application/)): each field, case, trimming, notes exclusion, limits, input validation, and propagation of repository errors. They also cover the MCP tool ([`test/mcp/`](test/mcp/)): discovery and invocation on both protocol eras, invalid input, empty results and safe error mapping. One set runs the tool over the real Sheets adapter and an in-memory Sheets API, to confirm it only reads.
- Reliability tests ([`test/reliability/`](test/reliability/)) build the coordinator the way the Durable Object does: the journal in real object storage and the real Sheets adapter. They inject faults into the in-memory Sheets API's HTTP answers. They cover concurrent same-key, conflicting-key and same-email adds (one append each), duplicate previews without mutation, canonical rows, RAW literals, the journal at the dispatch boundary, a 403, timeouts, lost responses and 5xx before and after the row lands, failed reconciliation reads, an object aborted mid-append, and `search_contacts` while writes are blocked. See the [add_contact demo](docs/demo/add-contact-demo.md#1-automated-reliability-tests).
- `npm run test:live` ([`vitest.live.config.ts`](vitest.live.config.ts), [`test/live/`](test/live/)) runs against a real, dedicated synthetic spreadsheet, with the credentials in `.dev.vars`. `npm test` and `npm run check` never run it. `search.live.ts` checks the read path ([search demo](docs/demo/search-contacts-demo.md)). `add-contact.live.ts` needs the service account as Editor. It adds, retries and conflicts on a worksheet tab it creates for the run, which gives it its own coordinator, and then deletes that tab. It never writes to the seed worksheet ([add_contact demo](docs/demo/add-contact-demo.md#2-live-google-sheets-check)). `enhance-contact.live.ts` does the same for fills, replacements, stale previews and rejected requests, without injecting failures ([enhance_contact demo](docs/demo/enhance-contact-demo.md#2-live-google-sheets-check)).
- Google authentication tests generate a throwaway RSA key with Web Crypto on each run and answer token requests with a mock `fetch`. They verify the JWT's signature, check that no secret reaches an error, and fail if anything is written to the console.
- A second Vitest project, `auth-integration`, sends concurrent requests to a test-only Worker entry ([`test/integration/token-worker.ts`](test/integration/token-worker.ts)) in the same workerd isolate. Its global `fetch` reaches a Node.js mock of Google's token endpoint (Miniflare's outbound service), which verifies the assertion. The test checks that concurrent requests share one exchange, that a failure is not cached, and that later requests reuse the token. `wrangler.jsonc` still points at `src/index.ts`.
- Contact domain tests ([`test/domain/`](test/domain/)) cover each schema, field boundary, business invariant and normalization rule. Expected contact IDs and record versions are fixed values computed independently with Node.js `crypto`, so a change to the namespace or the serialization fails the tests.
- Write journal tests ([`test/domain/journal.*.test.ts`](test/domain/)) cover valid and invalid add and enhancement entries, hash, timestamp and attempt-count validation, observations, every resolution-record field, and every pair of statuses (permitted and prohibited, with and without a resolution).
- `enhance_contact` MCP tests ([`test/mcp/enhance-contact-tool.test.ts`](test/mcp/enhance-contact-tool.test.ts)) cover discovery and invocation on both protocol eras, rejection of a missing or false `confirm` and every other invalid-input class before the writer is called, the updated contact and changed fields, duplicate emails, and the mapping of stale, missing, no-op, fill/replace, unresolved, upstream, configuration and internal failures. They also check that the Worker-side repository is never used, that the request reaches the real Durable Object, and that no contact value reaches an error or a log line.
- Enhancement workflow tests ([`test/application/enhance-coordinator.test.ts`](test/application/enhance-coordinator.test.ts), and [`test/reliability/enhance-contact-reliability.test.ts`](test/reliability/enhance-contact-reliability.test.ts) over real Durable Object storage and the Sheets adapter) cover stale previews, fill and replace rules, duplicate emails, serialization with adds, the dispatch boundary, definite and ambiguous outcomes, interruption and the write block. See the [enhance_contact demo](docs/demo/enhance-contact-demo.md#1-automated-reliability-tests).
- Write coordinator tests ([`test/application/write-coordinator.test.ts`](test/application/write-coordinator.test.ts), [`test/coordinator/`](test/coordinator/)) use an in-memory journal and a scripted repository ([`test/helpers/coordinator.ts`](test/helpers/coordinator.ts)). They cover the queue, durable `PENDING` before dispatch, the attempt count, definite and ambiguous outcomes, reconciliation of interrupted entries to each status, absence giving `UNRESOLVED`, a failed reconciliation read staying `PENDING`, delayed writes, blocking across restarts, the retention policy (eligibility, the 30-day boundary, the batch limit, no pruning while blocked), and journal content. Failure-injection tests ([`test/helpers/interruption.ts`](test/helpers/interruption.ts)) stop a running coordinator after `PENDING` is durable, at the dispatch boundary, and after dispatch with and without the append landing. They then check that a reactivated coordinator recovers before any new write, never resends the append, and stays blocked across a further reactivation when evidence is insufficient. They run on the in-memory journal and, with the object aborted, on real Durable Object storage. The Durable Object tests also cover identity, round-trips, an unreadable entry, serialization, and the journal and block surviving `evictDurableObject`.
- Journal administration tests ([`test/application/journal-administration.test.ts`](test/application/journal-administration.test.ts), [`test/coordinator/journal-admin.test.ts`](test/coordinator/journal-admin.test.ts)) cover signed-request checks, replay, operator enrolment, `list` and `inspect`, and that neither changes the journal or the sheet or shows a contact value. The operator tool's own tests ([`test/admin/`](test/admin/)) run in Node.js.
- Sheets repository tests ([`test/sheets/`](test/sheets/)) run the adapter against an in-memory fake of the four Sheets API calls ([`test/helpers/sheets.ts`](test/helpers/sheets.ts)) and against scripted `fetch` responses. They cover the header contract, row mapping, blank and malformed rows, duplicate IDs, the 5,000-contact boundary, request URLs, A1 ranges, authorization headers, RAW payloads, timeouts, read retries and `Retry-After`, and that writes are sent once. They also check that a failed contract check or malformed data sends no write, and that no token or contact value reaches an error.
- [Biome](https://biomejs.dev/) formats and lints TypeScript and JSON ([`biome.json`](biome.json)). It uses Biome's recommended rules, with one exception: `useLiteralKeys` is off, because it conflicts with TypeScript's `noPropertyAccessFromIndexSignature`. An override restricts imports in `src/domain/` to `zod`, `uuid`, the module's own folder and the contact domain's index (`../contacts`, which the journal reuses for IDs, timestamps and text checks), and another keeps `src/application/` from importing `google/`, `sheets/`, `mcp/` or `http/` code. Markdown, the generated types file and `spikes/` are excluded.
- **Worker code cannot use Node.js-only APIs.** `tsconfig.json` checks `src/` against the generated `workerd` runtime types only, so `node:*` modules, `process` and `Buffer` fail to compile. The `nodejs_compat` flag is not enabled. Note that recent `workerd` releases expose some `node:*` modules even without it, so the type check is the guard. Tests and `vitest.config.ts` have their own configs ([`test/tsconfig.json`](test/tsconfig.json), [`tsconfig.node.json`](tsconfig.node.json)).
- [`worker-configuration.d.ts`](worker-configuration.d.ts) is generated. After changing `wrangler.jsonc`, run `npm run types` and commit the result. `npm run check` fails if the file is out of date or if a known setting has the wrong type; an unknown setting only gives a warning. Both scripts use `--strict-vars false`, which records the type of a variable instead of its value. Without it, every change to the operator list would change this file and copy public keys into it. Both scripts take the variable names from the tracked `.dev.vars.example` and never read your local `.dev.vars`, so the result is the same on every machine. When you add a configuration variable, add it to `.dev.vars.example` as well.

### Project structure

```text
src/
  index.ts            Worker entry point; delegates to the router, no application logic
  http/router.ts      Routes /mcp and /health; JSON 404/405
  http/authentication.ts
                      Bearer-token check in front of /mcp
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
  coordinator/        WriteCoordinator Durable Object, its journal storage and
                      deterministic identity
  sheets/             Google Sheets adapter: worksheet contract and row mapping,
                      Sheets API client (timeouts, read retries), repository
test/                 Vitest tests, run in workerd (helpers/ holds test fixtures;
                      integration/ holds the cross-request auth test; domain/
                      holds the contact domain tests; sheets/ the adapter tests;
                      application/ and mcp/ the search and coordinator tests; coordinator/ the Durable Object tests; live/ the live
                      Sheets check, run only by npm run test:live)
scripts/              Owner-run check of the deployed MCP tools
docs/demo/            Synthetic demo spreadsheet seed and search demo guide
biome.json            Biome formatting and lint configuration
wrangler.jsonc        Wrangler configuration (workers.dev endpoint; write coordinator binding)
.dev.vars.example     Placeholder local configuration; copy to .dev.vars
```

Transport (`http/`, `mcp/handler.ts`) is kept apart from MCP server definition (`mcp/server.ts`). Configuration (`config/`), Google authentication (`google/`) and the Sheets adapter (`sheets/`) are independent of both. `mcp/handler.ts` is the one place that joins configuration to the adapter for a request. The adapter depends on the application's port (`application/`), never the other way round. Application services such as the search use case live in `application/`, and MCP tool modules only adapt them.

### Deployment

**Deployed** to Cloudflare's native `workers.dev` endpoint, `https://google-sheets-crm-mcp.ashishpadave.workers.dev/mcp`, as a demonstration with synthetic contacts. Every MCP request needs the bearer token. Running `wrangler deploy` with a logged-in account publishes a new version, so do not run it without the owner's approval. There is deliberately no deploy script.

`npm run deploy:check` bundles the Worker and validates the configuration without uploading anything or needing an account. The [Cloudflare deployment guide](docs/deployment/cloudflare-deployment.md) covers prerequisites, variables and secrets, redeploying without losing the write journal, rollback and known limitations. To connect a client, see [client setup](docs/deployment/client-setup.md).

## Documentation

- [Project brief](docs/requirements/project-brief.md)
- [Requirements](docs/requirements/requirements.md)
- [Acceptance criteria](docs/requirements/acceptance-criteria.md)
- [Operational limits](docs/requirements/operational-limits.md)
- [Architecture](docs/architecture/architecture.md)
- [Architecture decision records](docs/architecture/decisions/)
- [Journal recovery design](docs/architecture/journal-recovery-design.md): accepted design of the operator tool for resolving blocked writes. Resolving is not implemented
- [Architecture evidence](docs/architecture/evidence/): historical spike findings cited by ADR-004 and ADR-005, not the current implementation
- [Search demo](docs/demo/search-contacts-demo.md): synthetic spreadsheet seed, live Google Sheets check, and MCP Inspector and Claude Desktop walkthroughs
- [add_contact demo](docs/demo/add-contact-demo.md): reliability tests, live add check on an isolated worksheet, MCP Inspector walkthrough, and the guarantees and limits of unresolved writes
- [enhance_contact demo](docs/demo/enhance-contact-demo.md): reliability tests, live enhancement check, MCP Inspector walkthrough, and the external-editor race
- [Cloudflare deployment guide](docs/deployment/cloudflare-deployment.md): prerequisites, variables and secrets, validation, deployment steps and rollback
- [Client setup for the deployed endpoint](docs/deployment/client-setup.md): MCP Inspector, Claude Code and Claude Desktop, without exposing the token
- [Deployed journal persistence results](docs/deployment/journal-persistence-verification.md): what was observed on Cloudflare and what is inferred
- [Operator access path proof](docs/deployment/journal-access-proof.md): what is proven for the ADR-006 operator tool, how to repeat it, and the Cloudflare permission it needs
- [Journal administration](docs/deployment/journal-administration.md): operator keys, and how to list and inspect blocked writes
- [Deployed tool verification](docs/deployment/tool-verification.md): results for the MCP tools on the deployed endpoint
- [GitHub workflow](docs/development/github-workflow.md): how issues, branches, pull requests, review and merge approval fit together, and the issue and PR templates

## Status and next steps

The MVP requirements, tool contracts and Google Sheets consistency rules remain the functional baseline. Architecture documents and ADRs reflect the approved TypeScript/Cloudflare Workers direction.

Milestone 1 is in progress. The TypeScript Worker foundation ([#16](https://github.com/ashishpadave/google-sheets-mcp/issues/16)) provides the project tooling, local `wrangler dev` execution, tests in the Workers runtime and a stateless MCP endpoint. Configuration validation and Google service-account authentication ([#20](https://github.com/ashishpadave/google-sheets-mcp/issues/20)) and the contact domain model, validation and canonicalization ([#22](https://github.com/ashishpadave/google-sheets-mcp/issues/22)) are implemented and unit-tested. `search_contacts` uses them.

Milestone 2 has started. The contact repository port and the Google Sheets adapter ([#24](https://github.com/ashishpadave/google-sheets-mcp/issues/24)) are implemented and tested against a mocked Sheets API. `search_contacts` reads through them; only the write coordinator writes through them.

Milestone 3 has started. The write journal model and its status-transition rules ([#26](https://github.com/ashishpadave/google-sheets-mcp/issues/26)) are defined and unit-tested. The write coordinator Durable Object ([#34](https://github.com/ashishpadave/google-sheets-mcp/issues/34)) persists and uses them: serialized writes, the journal in durable storage, reconciliation and the unresolved-write block. The `add_contact` MCP tool ([#36](https://github.com/ashishpadave/google-sheets-mcp/issues/36)) forwards every add to it. Read-only `search_contacts` ([#30](https://github.com/ashishpadave/google-sheets-mcp/issues/30)) is implemented and covered by automated tests. Its live Google Sheets check and client demonstration are reproducible with the [search demo](docs/demo/search-contacts-demo.md). Their recorded evidence is in the issue's pull request.

The M3.3 verification ([#37](https://github.com/ashishpadave/google-sheets-mcp/issues/37)) adds end-to-end reliability tests over Durable Object storage and the Sheets adapter, a live add check on an isolated worksheet, and an MCP Inspector walkthrough ([add_contact demo](docs/demo/add-contact-demo.md)). Writes are serialized only among this server's own requests: there is no transactional write and no uniqueness guarantee against people editing the spreadsheet directly. An `UNRESOLVED` write blocks all writes, and no operator-resolution interface exists yet.

The `enhance_contact` MCP tool ([#44](https://github.com/ashishpadave/google-sheets-mcp/issues/44)) forwards every enhancement to the coordinator's enhancement workflow. Its verification ([#45](https://github.com/ashishpadave/google-sheets-mcp/issues/45)) adds reliability tests, a live check on an isolated worksheet and an MCP Inspector walkthrough ([enhance_contact demo](docs/demo/enhance-contact-demo.md)). An edit made directly in the spreadsheet can still race with an enhancement, because Google Sheets has no row-level compare-and-swap.

Bearer-token authentication ([#48](https://github.com/ashishpadave/google-sheets-mcp/issues/48)) protects the MCP endpoint and all three tools.

Milestone 4.1 has started. The Cloudflare deployment configuration is prepared and validated locally ([#52](https://github.com/ashishpadave/google-sheets-mcp/issues/52)). The Worker is deployed with synthetic data on a dedicated worksheet ([#53](https://github.com/ashishpadave/google-sheets-mcp/issues/53)). Journal persistence was verified on a separate test Worker; for the demonstration Worker's own namespace it is inferred ([results](docs/deployment/journal-persistence-verification.md)). All three MCP tools were verified on the deployed endpoint with MCP Inspector and Claude Code ([#55](https://github.com/ashishpadave/google-sheets-mcp/issues/55), [results](docs/deployment/tool-verification.md)).

Next: the operator resolution mechanism. Its design is accepted in [ADR-006](docs/architecture/decisions/ADR-006-operator-journal-recovery.md) ([#62](https://github.com/ashishpadave/google-sheets-mcp/issues/62)). A local operator tool can list and inspect blocked writes ([#64](https://github.com/ashishpadave/google-sheets-mcp/issues/64)). It is verified on the isolated test Worker only, and resolving is not implemented.

## Licence

To be selected before public code implementation.
