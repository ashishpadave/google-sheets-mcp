# MVP Acceptance Criteria

- **Status:** Draft for owner review
- **Milestone:** MVP 0.1
- **Related:** [Project Brief](project-brief.md), [Requirements](requirements.md)

These criteria define observable outcomes for the initial release. They will be converted into GitHub Issues after the requirements baseline is approved.

## AC-01: MCP connection and discovery
- [ ] An MCP-compatible client can connect to the configured remote endpoint over HTTPS.
- [ ] An unauthenticated request is rejected.
- [ ] An authenticated client completes MCP initialization.
- [ ] Tool discovery returns exactly the intended MVP tools: `search_contacts` and `add_contact`.
- [ ] Tool input schemas and descriptions are available to the client.
- [ ] The server can be tested without Claude API access.

## AC-02: Search contacts
- [ ] A valid query returns matching contacts from the configured worksheet.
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
- [ ] The server generates a unique contact ID and UTC creation timestamp.
- [ ] Caller-supplied server-managed fields are rejected or ignored according to the final schema; they are never persisted.
- [ ] The returned confirmation identifies the saved contact.
- [ ] A failed write is not reported as successful.

## AC-04: Spreadsheet boundary and schema
- [ ] The server reads only the spreadsheet and worksheet configured by the operator.
- [ ] Tool callers cannot supply an alternate spreadsheet ID or worksheet name.
- [ ] A missing worksheet or incompatible header row produces a clear, safe error.
- [ ] The server does not expose arbitrary Google Drive or Sheets API operations.

## AC-05: Security
- [ ] The remote endpoint rejects missing and invalid bearer tokens.
- [ ] Valid authentication permits only the implemented tool operations.
- [ ] Google credentials and MCP bearer token are provided through runtime secret configuration.
- [ ] No secret appears in source control, Docker image layers, normal logs or error responses.
- [ ] The Google service identity is restricted to the demonstration spreadsheet.
- [ ] Public deployment uses HTTPS.
- [ ] Demonstration records are synthetic.

## AC-06: Reliability and error handling
- [ ] Google API timeout and upstream errors are converted to controlled tool errors.
- [ ] Quota/rate-limit responses are handled without unbounded retries.
- [ ] Logs provide enough diagnostic context without logging secrets or full contact data.
- [ ] The server starts with valid configuration and fails clearly with invalid required configuration.
- [ ] Graceful shutdown is verified.

## AC-07: Quality and reproducibility
- [ ] Unit tests cover validation and core search/add behavior.
- [ ] Integration tests cover Google Sheets adapter behavior against mocks and, separately, a dedicated test spreadsheet.
- [ ] MCP protocol behavior is tested using MCP Inspector or an equivalent client.
- [ ] Formatting, lint, type-check and build checks pass.
- [ ] Docker image builds and starts with documented configuration.
- [ ] A clean checkout can be configured and run using README instructions.
- [ ] No Claude API or paid LLM API is required to build, test or run the server.

## AC-08: Documentation and demonstration
- [ ] README describes the problem, scope, architecture, setup and limitations.
- [ ] Required environment variables and secret setup are documented with safe examples.
- [ ] Tool schemas and examples are documented.
- [ ] A synthetic test spreadsheet setup guide is provided.
- [ ] A demonstration shows tool discovery, contact search and contact creation through an MCP-compatible client.
- [ ] Implemented, verified, deployed and planned functionality are clearly distinguished.

## Release decision

The MVP is accepted only when all mandatory criteria are verified or an explicit, owner-approved exception is documented with its risk and follow-up. A passing checklist without linked evidence is insufficient.
