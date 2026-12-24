# Architecture: Google Sheets CRM MCP

- **Status:** Approved — MVP 0.1, runtime revised 2026-12-22
- **Baseline:** MVP 0.1
- **Related:** [Project brief](../requirements/project-brief.md), [Requirements](../requirements/requirements.md), [Acceptance criteria](../requirements/acceptance-criteria.md), [Operational limits](../requirements/operational-limits.md)
- **Last updated:** 2026-12-22

> **Revision note (2026-12-22).** The MVP 0.1 architecture approved on 2026-12-17 described one Node.js process in a Docker container, behind Cloudflare Tunnel and a reverse proxy, with in-process write locks. The owner has since approved a TypeScript Cloudflare Workers runtime ([ADR-005](decisions/ADR-005-typescript-cloudflare-workers.md)) with all writes coordinated by one Durable Object ([ADR-004](decisions/ADR-004-durable-object-write-coordinator.md)). This document describes the revised architecture. Tool contracts, the data model and business rules are unchanged. Earlier decisions are preserved in their ADRs with amendment notes.

## 1. Architecture goals

1. Expose a narrow, model-independent contact-management interface through MCP.
2. Keep Google Sheets access behind an application-owned adapter.
3. Enforce a fixed spreadsheet/worksheet boundary in server configuration.
4. Make duplicate enrichment explicit, reviewable and user-confirmed.
5. Make validation, business rules and tool behavior testable without live Google or LLM APIs.
6. Run as a single Cloudflare Worker, with one Durable Object coordinating writes, and no other infrastructure.

## 2. System context

The MCP client is responsible for natural-language interaction, displaying previews and obtaining user confirmation. The MCP server is responsible for protocol handling, authentication, input validation, business rules and controlled Google Sheets access. Google Sheets is the persistence store for this POC.

```mermaid
flowchart LR
    U[User] --> C[MCP-compatible AI Client]
    C <-->|MCP Streamable HTTP / HTTPS| S[Cloudflare Worker: Google Sheets CRM MCP]
    S -->|reads| G[Google Sheets API]
    S -->|add / enhance| DO[Write Coordinator Durable Object]
    DO -->|writes| G
    G --> W[(Configured Google Spreadsheet)]
    S --> L[Structured Logs]
```

The model provider, if any, belongs to the external MCP client. The server does not call an LLM API.

## 3. Container and component view

```mermaid
flowchart TB
    subgraph Worker["Cloudflare Worker (any isolate)"]
      T[Streamable HTTP Transport, stateless]
      AUTH[Bearer Authentication and Request Limits]
      REG[Tool Registry]
      VAL[Zod Input Schemas]
      APP[Contact Application Service]
      DUP[Duplicate Detection / Preview]
      PORT[Contact Repository Interface]
      CFG[Validated Configuration]
      LOG[Logger / Error Mapper]
      T --> AUTH --> REG --> VAL --> APP
      APP --> DUP
      APP --> PORT
      CFG --> T
      CFG --> PORT
      APP --> LOG
    end
    subgraph Coordinator["Write Coordinator Durable Object (one named instance)"]
      Q[Serialized Write Queue]
      J[(Write Journal)]
      IDEM[Idempotency and Reconciliation]
      Q --> IDEM --> J
    end
    APP -->|add_contact, enhance_contact| Q
    PORT --> ADAPTER[Google Sheets Repository Adapter]
    IDEM --> ADAPTER
    ADAPTER --> GAUTH[Service-account Token: Web Crypto JWT]
    ADAPTER --> API[Google Sheets API via fetch]
```

### Responsibilities

| Component | Responsibility |
|---|---|
| Streamable HTTP transport | Stateless MCP protocol handling over HTTP; no session Durable Object |
| Authentication and request limits | Validate bearer token, body size and the approximate per-isolate rate limit, and refuse JSON-RPC batches, before MCP tool execution |
| Tool registry | Register exactly the three supported tools |
| Zod schemas | Validate and constrain every tool input |
| Contact application service | Implement search, add, duplicate and enhancement rules |
| Duplicate detection | Normalize email, identify matching rows and build comparison preview |
| Write coordinator Durable Object | Serialize all writes, persist the write journal, enforce idempotency and reconcile ambiguous outcomes (ADR-004) |
| Contact repository interface | Isolate business logic from Google Sheets API details |
| Google Sheets adapter | Read and write only the configured worksheet using `fetch` |
| Service-account token provider | Sign a service-account JWT with Web Crypto and exchange it for a short-lived access token; cache per isolate/object |
| Configuration | Validate Worker bindings, variables and secrets, and fixed resource identifiers |
| Error mapper/logger | Return safe MCP errors and structured operational logs |

## 4. Technology stack

| Concern | Technology |
|---|---|
| Runtime | Cloudflare Workers (`workerd`); local development with Wrangler |
| Language | TypeScript, strict mode |
| MCP | Official MCP TypeScript SDK |
| Remote transport | Streamable HTTP, stateless |
| Input validation | Zod |
| Google integration | Google Sheets REST API over `fetch`; service-account JWT signed with Web Crypto. The Node.js Google API client is not used |
| Write coordination | One Cloudflare Durable Object with its own durable storage for the journal |
| Tests | Vitest, running tests inside `workerd` through `@cloudflare/vitest-plugin` |
| HTTP/runtime tests | MCP Inspector or equivalent MCP client against `wrangler dev` |
| Packaging and deployment | Wrangler configuration; no Docker image |
| Logging | Structured JSON logs to the Workers console |
| Dependency management | npm with committed lockfile |

**Pinned versions.** Issue #16 fixed the following exact versions. They are pinned in `package.json`, `package-lock.json`, `.nvmrc` and `wrangler.jsonc`, and change only deliberately.

Runtime (deployed with the Worker):

| Component | Version |
|---|---|
| MCP TypeScript SDK (`@modelcontextprotocol/server`) | 2.6.0 |
| Workers compatibility date | 2026-12-17 |

Development and testing (not deployed):

| Component | Version |
|---|---|
| Node.js (local toolchain only; Worker code does not run on Node.js) | 24.24.0 |
| TypeScript | 7.1.2 |
| Wrangler | 4.176.2 |
| `workerd` (bundled with Wrangler; local runtime) | 1.20261217.1 |
| Vitest | 5.1.2 |
| `@cloudflare/vitest-plugin` | 1.13.2 |

The compatibility date is the newest one the pinned `workerd` release supports, so it moves together with a Wrangler upgrade. The project must not depend on Claude API, another LLM API, or a specific MCP client.

**MCP protocol lifecycle.** Lifecycle and initialization behaviour follow the protocol versions supported by the pinned MCP TypeScript SDK version and the version negotiated with each client. The architecture does not assume that an initialization handshake is always required, or that it is never required. Tests exercise whatever lifecycle the negotiated protocol version defines.

## 5. Tool contracts and behavior

### 5.1 search_contacts

Input:
- `query`: required, trimmed, non-empty string, bounded length.
- `limit`: optional integer; default 20, maximum 100.

Behavior:
- Read the configured worksheet.
- Match case-insensitive partial text against name, email, phone and company.
- Return only documented contact fields.
- Return an empty array for no matches.
- Never mutate the spreadsheet.

The Worker performs search reads directly against Google Sheets; reads do not pass through the write coordinator. For the small demonstration dataset, load the bounded contact range and filter in the application service. Do not add a search index or database for the MVP. Establish a maximum supported row count and measure performance during validation.

### 5.2 add_contact

Input:
- `idempotency_key`: required UUID generated by the MCP client for this logical add operation; reuse the same key for retries of that operation.
- `name`: required.
- `email`, `phone`, `company`, `notes`: optional subject to validation and length limits.
- At least one of email or phone is required.

Behavior:
1. Validate and normalize input.
2. Derive a stable contact ID from a fixed UUID namespace and the idempotency key (UUID v5).
3. Look for that contact ID before attempting an append.
4. If the ID already exists and the normalized payload matches, return the previously created contact as an idempotent success.
5. If the ID exists but the payload differs, return an idempotency conflict; do not write.
6. If no prior operation is found, check for duplicate normalized email.
7. If one or more matching email records exist, return all candidate records and comparison previews. Do not append or modify.
8. If no duplicate exists, append exactly one row with server-generated ID and timestamps.

The client must generate a new idempotency key for a genuinely new add operation and reuse the original key only for retries. The deterministic ID check protects against an ambiguous append response followed by a retry. The Worker validates input and forwards the operation to the write coordinator Durable Object. Steps 3–8 run inside the coordinator's serialized critical section, re-reading the sheet there, with a journal entry persisted before the append (ADR-004). Google Sheets has no unique constraint, so this is a mitigation among the server's own writes, not a transactional guarantee.

### 5.3 enhance_contact

Input:
- `contact_id`: selected existing record.
- `expected_record_version`: opaque SHA-256 fingerprint returned in the preview, calculated from the contact ID, editable field values and `updated_at`.
- `fill_fields`: values to apply only when the current field is blank.
- `replace_fields`: explicitly selected populated fields and replacement values.
- `confirm`: required boolean and must be true.

Behavior:
1. Read the target contact from the configured worksheet.
2. Confirm that the contact exists and its calculated SHA-256 `record_version` equals `expected_record_version`. This detects changes to editable cell values even if a manual spreadsheet edit leaves `updated_at` untouched.
3. Validate that only permitted user-editable fields are requested.
4. Apply fill-only changes and explicitly selected replacements. Reject the whole request, identifying the fields, if a fill target is populated with a different value (`FILL_TARGET_POPULATED`) or a replacement target is blank (`REPLACE_TARGET_BLANK`).
5. Ignore requested values equal to the current value; reject a request with no effective changes (`NO_EFFECTIVE_CHANGES`).
6. If the email changes, reject the request with `DUPLICATE_CONTACT` and the matching contacts when a different contact already has the new email (normalized comparison, as for `add_contact`). An unchanged email is not checked.
7. Update `updated_at` and return the resulting record and changed-field list.

A missing target is `CONTACT_NOT_FOUND` and a fingerprint mismatch is `STALE_CONTACT`. No rejection in steps 1–6 changes the sheet or creates a journal entry.

Steps 1–7 run inside the write coordinator's serialized critical section.

The MCP client must present the exact proposed changes and obtain user approval before invoking this tool. The server cannot independently prove that a human clicked or spoke an approval. The confirmation flag is an explicit protocol-level guard, not cryptographic proof of consent.

Google Sheets does not provide row-level compare-and-swap. A read/check/write sequence can race with an external editor. The write coordinator serializes this server's own writes but does not eliminate external-edit races. The update writes the whole row (`contact_id` and `created_at` unchanged), so an external edit to the row between the fingerprint check and the update is overwritten, and rows moved in that window can misdirect it. This limitation must be documented in the demo. Do not claim strict optimistic concurrency guarantees.

After an enhancement timeout, do not blindly repeat the write. Re-read the contact and reconcile whether the intended values were applied. If the outcome remains ambiguous, the coordinator records the operation as unresolved, returns a safe error requiring review, and requires a fresh preview (ADR-004).

### 5.4 Write coordination

All writes pass through one Durable Object, named from the configured spreadsheet ID and worksheet name ([ADR-004](decisions/ADR-004-durable-object-write-coordinator.md)):

- Writes execute one at a time through an explicit queue or mutex. The runtime's input gates are not relied on, because other requests can run while the object awaits an outbound `fetch()`.
- A minimal journal records each write's intent and outcome with the status `PENDING`, `SUCCEEDED`, `FAILED` or `UNRESOLVED`. It stores identifiers and hashes, not contact field values. The `PENDING` entry is persisted before the Sheets write is sent.
- Ambiguous outcomes are never blindly retried. A `PENDING` entry, including one left by an interrupted operation, is reconciled by re-reading the sheet using operation-specific evidence: for an add, the expected `contact_id` and the journaled payload hash; for an enhancement, the target contact, the intended field changes and the expected post-write fingerprint. Evidence of success makes it `SUCCEEDED`, evidence of definite failure makes it `FAILED`, and an ambiguous outcome makes it `UNRESOLVED`. A contact's absence from a reconciliation read, or the passing of any waiting period, is never by itself evidence that a write failed.
- While any entry is `UNRESOLVED`, all new writes are rejected with `WRITE_UNRESOLVED`. Reads continue.
- Automatic reconciliation never changes the status of an `UNRESOLVED` entry. It may record observations for the operator, which cannot resolve the entry. The blocking state never expires and is never cleared automatically, including after an eviction, restart or deployment.
- Only an explicit operator resolution, following ADR-004's recovery procedure, moves an entry from `UNRESOLVED` to `SUCCEEDED` or `FAILED`. Each resolution records the operator's identity, the resolution timestamp, the previous and new status, the resolution decision, the reason or supporting evidence, and the operator's explicit acceptance of responsibility.
- No administrative API or MCP tool for resolution exists in the MVP. A restricted local mechanism is accepted in [ADR-006](decisions/ADR-006-operator-journal-recovery.md). So far it can list and inspect entries, not resolve them.
- The journal must survive isolate restarts, Durable Object eviction and reactivation, and normal deployments. Deployments keep the same Durable Object class, binding, namespace and deterministic object name. Namespace migrations and destructive storage changes require explicit migration planning and verification (ADR-004).

## 6. Data model and worksheet contract

One configured worksheet with one header row and these columns, in this exact order:

| Column | Type / rule |
|---|---|
| `contact_id` | UUID; generated by server |
| `name` | Required trimmed string |
| `email` | Optional validated email |
| `phone` | Optional string; preserve entered representation |
| `company` | Optional string |
| `notes` | Optional non-sensitive text |
| `created_at` | Server-generated UTC ISO 8601 |
| `updated_at` | Server-generated UTC ISO 8601 |

At least one of email or phone is required. Email duplicate matching uses a documented normalization rule: trim surrounding whitespace and compare case-insensitively. Do not remove dots, plus-addressing or otherwise apply provider-specific equivalence rules.

Phone duplicate detection is not part of this MVP. Phone is searchable, but phone-only duplicate prevention is a known limitation.

The adapter must validate the configured worksheet and exact header contract before operating. It must not silently reorder columns, create worksheets or repair malformed data. A setup command or documented manual initialization procedure may create the header row before normal service operation.

## 7. Security boundaries

- The HTTP endpoint requires a high-entropy bearer token.
- Compare authentication credentials safely and never log the token.
- Public ingress must use HTTPS.
- The Google service identity must be shared only on the designated spreadsheet and have the minimum permission needed for reads and writes.
- Spreadsheet ID and worksheet name are server-side configuration, never tool arguments.
- No general Drive scopes or arbitrary Sheets operations are exposed.
- Validate all inputs and enforce string, request-body, result and timeout limits.
- Do not log full contact records, notes, credentials or authorization headers.
- Use synthetic data in public demonstrations.

A single bearer token is appropriate only for a controlled portfolio demonstration. It is not per-user identity, tenant isolation, delegated authorization or a production multi-user security model.

The Worker and the Durable Object run in the same script and share the Google credentials. Routing every write through the coordinator is enforced by code structure and tests, not by an access boundary.

## 8. Configuration

Proposed Worker bindings, variables and secrets:

| Name | Kind | Purpose |
|---|---|---|
| `MCP_BEARER_TOKEN` | Secret | Remote endpoint authentication secret |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | Secret | Service identity credentials: the JSON key file as Google issues it |
| `GOOGLE_SPREADSHEET_ID` | Variable | Fixed spreadsheet identifier |
| `GOOGLE_SHEET_NAME` | Variable | Fixed worksheet title |
| `LOG_LEVEL` | Variable | Logging verbosity |
| `MAX_CONTACT_ROWS` | Variable | Safety bound for worksheet reads |
| `GOOGLE_API_TIMEOUT_MS` | Variable | Upstream request timeout |
| Write coordinator | Durable Object binding | The single write coordinator (ADR-004) |

The credential format is one secret, `GOOGLE_SERVICE_ACCOUNT_JSON`, holding the service account's JSON key file unchanged; only `type`, `client_email` and `private_key` are read, and the token endpoint is fixed in code (issue #20; see [local development](../development/local-development.md#configuration)). Secrets are stored as Cloudflare Worker secrets and, in local development, in a git-ignored `.dev.vars` file. They must never be committed or placed in Wrangler configuration files. The write coordinator's Durable Object binding, class name and namespace are part of the deployed contract: they must not change between normal deployments, because the journal lives in that object (ADR-004). A Worker has no startup phase: validate required configuration on first use and fail with `CONFIGURATION_ERROR`, redacting secret values from diagnostics.

## 9. Request and data flow

### Search
1. Client invokes `search_contacts`.
2. Worker authenticates and validates input.
3. Application service asks repository for bounded records.
4. Adapter reads configured worksheet.
5. Application service filters and limits results.
6. Worker returns structured results.

### Add without duplicate
1. Client creates a UUID idempotency key for the logical operation.
2. Worker authenticates and validates input, then forwards the add to the write coordinator.
3. Coordinator waits for its turn in the serialized queue.
4. Coordinator derives contact ID and checks whether that operation already succeeded.
5. Coordinator checks normalized email duplicates.
6. If no duplicate, coordinator persists a `PENDING` journal entry, appends one row, records the outcome and returns the saved contact.
7. If the response is lost, retry with the same idempotency key; the coordinator checks the deterministic contact ID before appending again.

### Duplicate enrichment
1. `add_contact` detects matching email and returns candidates plus field-level preview.
2. Client presents the existing/proposed values and asks the user to choose a candidate and approve exact changes, or cancel.
3. On cancellation, client makes no write call.
4. On approval, client invokes `enhance_contact` with the selected contact ID, the preview's SHA-256 `record_version` fingerprint as `expected_record_version`, explicit changes and `confirm: true`.
5. Worker forwards the request to the write coordinator, which re-reads, validates freshness, journals and applies allowed changes.
6. If stale, server rejects and the client must obtain a fresh preview.

## 10. Error model

Map internal failures to stable, safe categories:
- `VALIDATION_ERROR`
- `UNAUTHENTICATED`
- `RATE_LIMITED` (this server's own request limit, answered with HTTP 429; Google's quota is `UPSTREAM_RATE_LIMITED`)
- `BATCH_NOT_SUPPORTED` (a JSON-RPC batch, refused with HTTP 400 before any message runs)
- `CONFIGURATION_ERROR`
- `SHEET_NOT_FOUND`
- `SHEET_SCHEMA_MISMATCH`
- `CONTACT_NOT_FOUND`
- `DUPLICATE_CONTACT` (a business result with candidate details, not an unexpected server failure)
- `STALE_CONTACT`
- `FILL_TARGET_POPULATED`, `REPLACE_TARGET_BLANK` (with the field names only) and `NO_EFFECTIVE_CHANGES` (section 5.3)
- `IDEMPOTENCY_CONFLICT`
- `WRITE_UNRESOLVED` (a write outcome could not be established, or an earlier unresolved write is blocking new writes; blocks all writes until an operator resolves it; see ADR-004)
- `UPSTREAM_RATE_LIMITED`
- `UPSTREAM_TIMEOUT`
- `UPSTREAM_UNAVAILABLE`
- `INTERNAL_ERROR`

Do not expose stack traces, raw Google API payloads, service-account details or secrets to the MCP client. Logs may include a correlation ID and safe diagnostic category.

## 11. Deployment topology

The application initially runs locally on the Workers runtime using Wrangler:

```mermaid
flowchart LR
    C[MCP Client / Inspector] -->|Streamable HTTP| WD[wrangler dev: Worker + Durable Object on workerd]
    WD --> GS[Google Sheets API]
    WD --> SEC[.dev.vars secrets, git-ignored]
```

A later public deployment, when approved, publishes the same Worker and Durable Object to Cloudflare, with the endpoint served over Cloudflare's HTTPS and secrets held as Worker secrets.

No Docker application deployment, PostgreSQL, Redis, Cloudflare Tunnel or Caddy is used for this application. Do not add a relational database, cache, queue service or other infrastructure for the initial POC. Workers may run requests in many isolates; correctness for writes comes from the single Durable Object coordinator, not from limiting instances.

## 12. Testing strategy

- Pure unit tests for validation, normalization, search, duplicate comparisons, merge rules, idempotency key derivation and error mapping.
- Repository contract tests using a fake/in-memory adapter.
- Google adapter tests with mocked API responses, including service-account token signing.
- Write coordinator tests: concurrent adds of the same contact produce one row; journal statuses and permitted transitions; ambiguous add and enhance outcomes; delayed writes; reconciliation of interrupted `PENDING` entries to `SUCCEEDED`, `FAILED` or `UNRESOLVED`; an absent contact on reconciliation yields `UNRESOLVED`, not `FAILED`; no ambiguous write is retried; `UNRESOLVED` entries survive restart, are not changed by automatic reconciliation and block all writes.
- Deployed tests confirming that the journal survives Durable Object eviction and redeployment.
- Separate integration test against a dedicated synthetic test spreadsheet.
- MCP client/Inspector tests for tool discovery, tool invocation and authentication against `wrangler dev`.
- Failure tests for timeout, quota, malformed sheet headers, duplicate candidates, stale preview, idempotent retry and idempotency conflict.
- Clean-checkout verification that `wrangler dev` starts with documented configuration.

No unit test should require Google credentials or a live LLM API.

## 13. Known limitations and deferred decisions

- Google Sheets is not a transactional database and does not enforce unique contact IDs or emails.
- Google Sheets does not provide transactional writes or row-level compare-and-swap.
- The write coordinator serializes this server's writes only. External spreadsheet modifications are outside its coordination.
- A delayed Sheets write may complete after reconciliation. Ambiguous writes are therefore held as `UNRESOLVED`, blocking all writes until an operator resolves them with an auditable resolution record. The resolution mechanism is defined in [ADR-006](decisions/ADR-006-operator-journal-recovery.md) and not implemented.
- Google's documented maximum Sheets API processing time (180 seconds when the spike evidence was gathered) is an operational limit to be reverified during implementation, not an architectural guarantee. Waiting for it does not establish that an ambiguous write failed.
- Changing the coordinator's class, namespace or naming scheme would orphan the journal. Such changes require an explicit, verified migration plan.
- The architecture reduces consistency risks but cannot eliminate them. It makes no transactional guarantee.
- Rate limiting is approximate and per Workers isolate. It is not a global limit, and it is a demonstration safeguard, not a production abuse-prevention mechanism. No Durable Object call is added for rate limiting. It is a token bucket per bearer token, counting HTTP requests after authentication. JSON-RPC batches are refused, so a request makes at most one tool call. The exact rules are in [local development](../development/local-development.md#rate-limit).
- Phone-only duplicate detection is deferred.
- One bearer token does not provide individual user identity or multi-tenant authorization.
- Search reads a bounded worksheet range and is intended for a small contact register, not a large CRM dataset.
- Audit history, soft delete, multi-user OAuth, multi-tenant configuration, bulk operations and a UI are out of scope.
- The credential format and the journal retention period must be fixed during implementation. (SDK, Wrangler and compatibility-date versions were fixed in issue #16; see section 4. The owner approved the journal retention policy on PR #38 for issue #34: automatic `SUCCEEDED` and `FAILED` entries are pruned once 30 days have passed since they last changed, inside the write critical section and only when the write may proceed; `PENDING`, `UNRESOLVED` and operator-resolved entries are never pruned.) The restricted local mechanism for resolving unresolved writes is defined in [ADR-006](decisions/ADR-006-operator-journal-recovery.md); the recovery procedure itself is defined in ADR-004.
- Behaviour across many isolates, eviction and deployments can only be verified in a deployed environment.

## 14. Architecture baseline approval

The owner approved the MVP 0.1 architecture and the associated decisions on 2026-12-17. On 2026-12-22 the owner approved the TypeScript Cloudflare Workers runtime ([ADR-005](decisions/ADR-005-typescript-cloudflare-workers.md)) and the Durable Object write coordinator ([ADR-004](decisions/ADR-004-durable-object-write-coordinator.md)), which revise the runtime, deployment and write-coordination parts of this document. Operational limits are specified in [Operational Limits](../requirements/operational-limits.md). Implementation work must follow these documents; changes require an issue and an ADR or requirements update where appropriate.
