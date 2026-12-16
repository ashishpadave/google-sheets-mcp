# MVP Acceptance Criteria

- **Status:** Approved — MVP 0.1
- **Milestone:** MVP 0.1
- **Related:** [Project Brief](project-brief.md), [Requirements](requirements.md)

These criteria define observable outcomes for the approved initial release and are traced to GitHub implementation Issues.

## AC-01: MCP connection and discovery
- [ ] An MCP-compatible client can connect to the configured remote endpoint over HTTPS.
- [ ] An unauthenticated request is rejected.
- [ ] An authenticated client completes MCP initialization.
- [ ] Tool discovery returns exactly the intended MVP tools: `search_contacts`, `add_contact` and `enhance_contact`.
- [ ] Tool input schemas and descriptions are available to the client.
- [ ] The server can be tested without Claude API access.

## AC-02: Search contacts
- [ ] A valid query returns matching contacts from the configured worksheet.
- [ ] The default result limit is 20 and a caller cannot request more than 100 results.
- [ ] Matching is case-insensitive.
- [ ] Partial matches work across the agreed searchable fields.
- [ ] Results contain only documented contact fields.
- [ ] Result count never exceeds the configured maximum.
- [ ] A query with no matches returns an empty result successfully.
- [ ] Search does not alter spreadsheet contents.
- [ ] Invalid or oversized query input is rejected with a safe validation error.

## AC-03: Add contact
- [ ] A contact with a name and at least one of email or phone can be added.
- [ ] A valid email is accepted; malformed email is rejected.
- [ ] A missing name or missing both email and phone is rejected.
- [ ] Optional fields respect documented length limits.
- [ ] Exactly one row is appended for a successful request.
- [ ] The client supplies a UUID idempotency key for the logical add operation.
- [ ] The server derives a stable contact ID from that key and generates a UTC creation timestamp.
- [ ] Repeating the same add request with the same key and same payload returns the existing contact without appending another row.
- [ ] Reusing the same key with a different payload returns an idempotency conflict without writing.
- [ ] Caller-supplied server-managed fields are rejected or ignored according to the final schema; they are never persisted.
- [ ] The returned confirmation identifies the saved contact.
- [ ] A failed write is not reported as successful.

## AC-04: Duplicate detection and user-confirmed enhancement
- [ ] Adding a contact with an email that already exists does not append a second row.
- [ ] The duplicate result includes every matching contact candidate and a field-by-field comparison of existing and proposed values.
- [ ] If multiple candidates exist, the client requires the user to select the target before enhancement.
- [ ] The preview identifies fields that are blank, identical or different.
- [ ] No spreadsheet data changes when a duplicate is detected.
- [ ] The client asks the user whether to enhance the existing record or cancel.
- [ ] If the user declines, no enhancement tool call is made and the record remains unchanged.
- [ ] The enhancement tool requires `confirm: true`.
- [ ] Enhancement fills blank fields by default and does not overwrite populated values unless the user explicitly selected those fields for replacement.
- [ ] Server-managed fields cannot be changed by the caller.
- [ ] A successful enhancement updates `updated_at` and returns the changed fields.
- [ ] If the record changed after the preview, the stale enhancement request is rejected using the SHA-256 `record_version` fingerprint and a fresh preview is required, including when a manual edit did not update `updated_at`.
- [ ] An ambiguous enhancement timeout is reconciled by reading the record; the same write is not blindly retried.
- [ ] Documentation explicitly states that Google Sheets cannot guarantee atomic row-level compare-and-swap and that in-process locking does not protect against external edits.
- [ ] A duplicate without any useful new information is reported without writing an unnecessary update.

## AC-05: Spreadsheet boundary and schema
- [ ] The server reads only the spreadsheet and worksheet configured by the operator.
- [ ] The MVP runs as a single application instance; horizontal replicas are not enabled.
- [ ] Tool callers cannot supply an alternate spreadsheet ID or worksheet name.
- [ ] A missing worksheet or incompatible header row produces a clear, safe error.
- [ ] The server does not expose arbitrary Google Drive or Sheets API operations.

## AC-06: Security
- [ ] The remote endpoint rejects missing and invalid bearer tokens.
- [ ] Valid authentication permits only the implemented tool operations.
- [ ] Google credentials and MCP bearer token are provided through runtime secret configuration.
- [ ] No secret appears in source control, Docker image layers, normal logs or error responses.
- [ ] The Google service identity is restricted to the demonstration spreadsheet.
- [ ] Public deployment uses HTTPS.
- [ ] Demonstration records are synthetic.

## AC-07: Reliability and error handling
- [ ] Google API timeout and upstream errors are converted to controlled tool errors.
- [ ] Quota/rate-limit responses are handled without unbounded retries.
- [ ] Logs provide enough diagnostic context without logging secrets or full contact data.
- [ ] The server starts with valid configuration and fails clearly with invalid required configuration.
- [ ] Graceful shutdown is verified.

## AC-08: Quality and reproducibility
- [ ] Unit tests cover validation and core search/add behavior.
- [ ] Integration tests cover Google Sheets adapter behavior against mocks and, separately, a dedicated test spreadsheet.
- [ ] MCP protocol behavior is tested using MCP Inspector or an equivalent client.
- [ ] Formatting, lint, type-check and build checks pass.
- [ ] Docker image builds and starts with documented configuration.
- [ ] A clean checkout can be configured and run using README instructions.
- [ ] No Claude API or paid LLM API is required to build, test or run the server.

## AC-10: Approved operational limits
- [ ] Contact field length limits are enforced: name 200, email 254, phone 50, company 200 and notes 2,000 characters.
- [ ] Search query length is limited to 200 characters.
- [ ] The service supports no more than 5,000 contact rows and fails clearly above that limit.
- [ ] Search defaults to 20 results and never returns more than 100.
- [ ] HTTP request bodies larger than 32 KiB are rejected.
- [ ] Process-local rate limiting enforces 60 requests per minute with burst capacity 10 per bearer token.
- [ ] Google API calls have a 10-second timeout.
- [ ] Only read-only calls receive bounded transient retries; append and update calls are never blindly retried.
- [ ] User-provided text is written as literal values and cannot be interpreted as spreadsheet formulas.
- [ ] Record fingerprint uses deterministic canonical serialization and changes when any included field changes.

## AC-09: Documentation and demonstration
- [ ] README describes the problem, scope, architecture, setup and limitations.
- [ ] Required environment variables and secret setup are documented with safe examples.
- [ ] Tool schemas and examples are documented.
- [ ] A synthetic test spreadsheet setup guide is provided.
- [ ] A demonstration shows tool discovery, contact search and contact creation through an MCP-compatible client.
- [ ] Implemented, verified, deployed and planned functionality are clearly distinguished.

## Release decision

The MVP is accepted only when all mandatory criteria are verified or an explicit, owner-approved exception is documented with its risk and follow-up. A passing checklist without linked evidence is insufficient.
