# Requirements: Google Sheets CRM MCP

- **Status:** Approved — MVP 0.1
- **Baseline:** MVP 0.1
- **Related:** [Project Brief](project-brief.md)
- **Revised:** 2026-12-22. Runtime, deployment and write-coordination requirements aligned with [ADR-004](../architecture/decisions/ADR-004-durable-object-write-coordinator.md) and [ADR-005](../architecture/decisions/ADR-005-typescript-cloudflare-workers.md). Functional behavior is unchanged.

## 1. Scope and terminology

The system consists of an MCP server, a configured Google Sheets document and an MCP-compatible client. The server exposes a narrow contact-management capability. The AI client and its model are external dependencies.

The terms **MUST**, **SHOULD** and **MAY** indicate requirement priority.

## 2. Functional requirements

### FR-01: MCP server lifecycle
- The application MUST run as an MCP server on Cloudflare Workers using the official MCP TypeScript SDK.
- The remote deployment MUST expose the MCP Streamable HTTP transport.
- The server MUST support the MCP lifecycle, tool discovery and tool invocation as defined by the protocol versions supported by the selected SDK and the version negotiated with the client. Initialization behaviour MUST follow that negotiation; the implementation MUST NOT assume that an initialization handshake is always required or never required.
- The server MUST NOT depend on process lifetime or in-memory state for correctness; Workers isolates may be created and evicted at any time.

### FR-02: Configured spreadsheet boundary
- The server MUST read the spreadsheet ID and worksheet name from configuration.
- The server MUST NOT accept an arbitrary spreadsheet ID or worksheet name from tool callers.
- The Google service identity MUST be granted access only to the demonstration spreadsheet where practical.
- The server MUST validate that the configured worksheet exists and has the expected headers.
- Missing or invalid configuration MUST cause a clear startup/operation failure without exposing secrets.

### FR-03: Search contacts tool
- The server MUST expose a tool named `search_contacts`.
- The tool MUST accept a non-empty search query.
- Search MUST be case-insensitive and perform partial matching across name, email, phone and company.
- Search MUST default to 20 results and MUST enforce an absolute maximum of 100 results.
- Search MUST return only the documented contact fields.
- Search MUST support a bounded `limit` parameter with a safe default and maximum.
- Search MUST NOT modify spreadsheet data.
- No-match results MUST be a valid empty result, not an error.
- The tool description MUST explain the search fields and result limit.

### FR-04: Add contact tool
- The server MUST expose a tool named `add_contact`.
- The tool MUST require a non-empty name.
- At least one of email or phone MUST be supplied.
- Email MUST be validated when present; optional text fields MUST have defined length limits.
- The caller MUST provide a UUID `idempotency_key` for each logical add operation and reuse it only when retrying that same operation.
- The server MUST derive a stable UUID `contact_id` from a fixed application namespace and the idempotency key, and MUST generate `created_at`.
- Before appending, the server MUST check whether the derived `contact_id` already exists. If it exists with the same normalized request payload, the server MUST return the existing contact as an idempotent success. If the key is reused with a different payload, the server MUST return an idempotency conflict and MUST NOT write.
- The server MUST append exactly one row using the configured column mapping when no prior operation or duplicate email exists.
- The tool MUST return a structured confirmation containing the generated contact ID and saved contact fields.
- Invalid input MUST NOT write a row.
- The tool MUST NOT accept caller-supplied values for server-managed fields.

### FR-05: Authentication and authorization
- The remote HTTP endpoint MUST require bearer-token authentication.
- Missing or invalid credentials MUST be rejected before tool execution.
- The bearer token MUST be configured outside source control and compared without leaking it in logs or errors.
- The Google service identity MUST have only the permissions needed to access the configured spreadsheet.
- The server MUST NOT expose a tool that changes the spreadsheet boundary or grants broader Google access.

### FR-06: Error behavior
- Tool errors MUST be understandable and safe for an MCP client to present.
- Errors MUST distinguish validation failures, missing configuration, authorization failures, not-found resources, quota/rate-limit conditions and transient upstream failures where practical.
- Errors MUST NOT contain access tokens, service-account private keys, raw authorization headers or unnecessary personal data.
- Transient upstream failures MAY be retried with bounded backoff only where the operation is safe to retry.
- The server MUST use explicit timeouts for Google API calls.

### FR-07: Observability
- The server SHOULD emit structured logs for startup, tool invocation outcome, upstream failures and shutdown.
- Logs MUST NOT contain secrets or full contact records by default.
- Requests SHOULD have correlation identifiers where supported by the transport/runtime.
- A health/readiness mechanism SHOULD be provided for deployment operations without exposing sensitive configuration.

### FR-08: User-confirmed contact enhancement
- The server MUST expose a tool named `enhance_contact`.
- Duplicate email matching MUST trim surrounding whitespace and compare case-insensitively; provider-specific transformations such as removing dots or plus-addressing MUST NOT be applied.
- When `add_contact` detects one or more existing email matches, the result MUST return all candidate contacts and show which proposed fields are missing, equal or different for each candidate.
- The client MUST require the user to select a target contact when multiple candidates are returned.
- Duplicate detection MUST NOT automatically merge, overwrite or append a second contact.
- The MCP client SHOULD present the existing and proposed values and ask the user whether to enhance the existing record or cancel.
- The client MUST NOT invoke `enhance_contact` until the user has explicitly confirmed the proposed changes.
- The `enhance_contact` tool MUST require an explicit confirmation field set to true, a target `contact_id`, the `expected_record_version` value (the opaque SHA-256 `record_version` fingerprint returned in the preview), and the field changes to apply.
- By default, enhancement MUST fill blank fields only. Replacing a populated field MUST require that field to be explicitly selected for replacement in the request.
- The server MUST reject attempts to change `contact_id`, `created_at` or other server-managed fields.
- The server MUST reject an enhancement that would set an email already held by a different contact, using the duplicate email matching above, without changing the spreadsheet.
- The server MUST update `updated_at` after a successful enhancement.
- If the contact has changed since the preview, the server MUST reject the stale update and require a fresh search/preview and confirmation. The comparison MUST use the record fingerprint, not only `updated_at`, because manual spreadsheet edits may leave timestamps unchanged.
- The implementation MUST document that Google Sheets does not provide row-level compare-and-swap; the read/check/write sequence cannot guarantee atomicity against external edits or other application instances.
- All writes MUST be serialized through the single Durable Object write coordinator (ADR-004), which persists a minimal write journal. This is a mitigation, not a transactional guarantee.
- After an ambiguous enhancement timeout, the server/client MUST reconcile by reading the contact and MUST NOT blindly retry the write. A write whose outcome cannot be established MUST remain unresolved and MUST block all subsequent writes. The unresolved state MUST NOT expire, MUST NOT be discarded automatically and MUST NOT be cleared silently after a restart; only an explicit operator action may resolve it (ADR-004).
- Reconciliation of a `PENDING` journal entry, including one left by an interrupted operation, MUST use operation-specific evidence (for an add, the expected `contact_id` and payload; for an enhancement, the target contact and the intended field changes). It MUST set `SUCCEEDED` only on evidence of success, `FAILED` only on evidence of definite failure, and `UNRESOLVED` otherwise. The absence of a contact from a reconciliation read, or the passing of a waiting period, MUST NOT by itself be treated as evidence of failure.
- Automatic reconciliation MUST NOT change the status of an `UNRESOLVED` entry. It MAY record observations for the operator.
- An operator resolution MUST record the operator's identity, the resolution timestamp, the previous status, the new status, the resolution decision, and the reason or supporting evidence, and MUST include the operator's explicit acceptance of responsibility for the resolution. Resolution MUST NOT be exposed as an MCP tool or through the public endpoint authenticated only by the MCP bearer token. The resolution mechanism is designed in Milestone 2 and is not part of the MVP implementation.
- If the user declines, the client MUST make no enhancement call and the spreadsheet MUST remain unchanged.
- The server MUST NOT claim that MCP itself can verify a human's intent; the confirmation workflow is enforced through client behavior plus the explicit confirmation parameter and server-side constraints.

## 3. Non-functional requirements

### NFR-01: Model independence
The MCP server MUST NOT call Claude API or any LLM API. Model selection, inference and natural-language reasoning belong to the external MCP client.

### NFR-02: Protocol interoperability
The server MUST use standard MCP protocol behavior through the official SDK and MUST be testable independently of a commercial AI client.

### NFR-03: Security
- All external traffic MUST use HTTPS in public deployment.
- Secrets MUST be provided as Worker secrets (or a git-ignored local `.dev.vars` file) and MUST NOT be committed, placed in Wrangler configuration or deployed artifacts, or printed in logs.
- Tool input MUST be validated at runtime.
- The application MUST apply conservative request and payload limits.
- The server MUST not expose arbitrary Google Drive or Sheets operations.

### NFR-04: Reliability
- Google API calls MUST have timeouts.
- Retry behavior MUST be bounded and appropriate to operation semantics.
- The server MUST return controlled errors when Google APIs are unavailable.
- A failed validation or failed write MUST not be reported as successful.
- The write coordinator's journal MUST survive Workers isolate restarts, Durable Object eviction and reactivation, and normal Worker deployments.
- Normal deployments MUST preserve the Durable Object namespace and the coordinator's stable object identity, and MUST NOT introduce a new coordinator identity or namespace in a way that makes existing journal entries inaccessible. Namespace migrations and destructive storage changes MUST have an explicit migration plan and MUST be verified to preserve every `PENDING` and `UNRESOLVED` entry (ADR-004).

### NFR-05: Performance
- Search MUST be bounded by a configurable maximum result count.
- The implementation SHOULD avoid repeated unnecessary Google API calls.
- Performance targets will be set after a baseline is measured against the selected synthetic dataset and hosting environment.

### NFR-06: Maintainability
- Source code MUST be TypeScript with strict type checking enabled.
- Runtime tool schemas MUST be validated using Zod or an equivalent schema-first approach.
- Application, MCP transport, Google Sheets adapter and configuration concerns MUST be separated.
- Dependencies MUST be pinned through a lockfile.
- Formatting, linting, build and automated test commands MUST be documented.

### NFR-07: Testability
- Unit tests MUST not require live Google or LLM APIs.
- Google integration tests SHOULD use a dedicated test spreadsheet and service identity.
- MCP protocol behavior MUST be exercised using an MCP test client/Inspector or equivalent automated client.
- Tests MUST cover success, invalid input, authorization failure and upstream failure paths.

### NFR-08: Deployability
- The application MUST run locally on the Workers runtime using Wrangler.
- Local development and test instructions MUST be reproducible.
- Public deployment, when approved, MUST be independently deployable as a Cloudflare Worker with its Durable Object, without Docker or additional infrastructure.
- Deployment configuration MUST not assume another portfolio application is running.

## 4. Proposed tool contracts

### `search_contacts`

Proposed input:

| Field | Type | Required | Description |
|---|---|---:|---|
| `query` | string | Yes | Text to match against name, email, phone or company |
| `limit` | integer | No | Maximum results; default 20, absolute maximum 100 |

Proposed output:
- A structured list of matching contacts.
- A result count.
- No spreadsheet mutation.

### `add_contact`

Proposed input:

| Field | Type | Required | Description |
|---|---|---:|---|
| `idempotency_key` | UUID | Yes | Stable key for this logical add operation; reuse for retries |
| `name` | string | Yes | Contact name |
| `email` | string | Conditional | Required if phone is absent |
| `phone` | string | Conditional | Required if email is absent |
| `company` | string | No | Organisation |
| `notes` | string | No | Non-sensitive notes |

Proposed output:
- Success indicator.
- Generated contact ID.
- Saved contact data.
- No secrets or internal credentials.

Exact field length limits, maximum worksheet row count, Google API timeout and bounded retry policy will be fixed before implementation. Search limits and duplicate matching defaults are defined above.

### `enhance_contact`

Proposed input:
- `contact_id`: existing record identifier.
- `expected_record_version`: the opaque SHA-256 `record_version` fingerprint returned in the duplicate preview, calculated from the contact ID, editable field values and `updated_at` ([Operational Limits](operational-limits.md), section 5). It is not a timestamp or a sequential version number.
- `fill_fields`: values to write only where the current field is blank.
- `replace_fields`: explicit field/value pairs selected by the user to replace populated values.
- `confirm`: must be true.

The tool returns the updated record and the fields changed. It rejects stale previews, invalid fields and requests with no effective changes. A requested value equal to the current value is ignored when the request has other effective changes. The whole request is rejected, and the offending fields are identified, if `fill_fields` names a field populated with a different value or `replace_fields` names a blank field. An enhancement that would set an email already held by a different contact is rejected as a duplicate, with the matching contacts. A timed-out enhancement is reconciled by re-reading the contact, not by blindly repeating the write.

## 5. Out of scope

- Contact deletion or general-purpose editing. The constrained user-confirmed enrichment operation defined in FR-08 is the only permitted update to an existing contact.
- Bulk insert/update/delete.
- Arbitrary spreadsheet or worksheet selection by the caller.
- General Google Drive search.
- Formula, formatting, chart or sheet administration.
- Multi-tenant SaaS behavior.
- LLM orchestration or prompt management.
- Billing, subscription management or a custom CRM UI.

## 6. Operational limits

Approved field lengths, dataset capacity, HTTP limits, rate limiting, timeout and retry policy are defined in [Operational Limits](operational-limits.md).

## 7. Traceability

Each requirement will be linked to one or more GitHub Issues. Issue closure requires test or review evidence demonstrating the relevant acceptance criteria.
