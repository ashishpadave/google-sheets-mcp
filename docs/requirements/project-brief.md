# Project Brief: Google Sheets CRM MCP

- **Project:** Google Sheets CRM MCP
- **Repository:** `ashishpadave/google-sheets-mcp`
- **Document status:** Approved — MVP 0.1
- **Project classification:** Business Application POC / AI Engineering POC
- **Delivery model:** Independent portfolio demonstration

## 1. Problem statement

Small businesses, freelancers and small operational teams frequently use Google Sheets as a lightweight contact register or basic CRM. The spreadsheet is accessible and familiar, but interacting with it through an AI assistant requires an integration layer.

Giving an AI client broad spreadsheet or Drive access is unnecessarily powerful for a narrowly defined contact-management task. A safer integration should expose a small set of business-oriented tools, validate all inputs, restrict access to a designated spreadsheet and make failures understandable.

**The problem this project addresses:** provide a controlled, model-independent MCP interface through which a compatible AI client can search, add and explicitly enrich contact records in one configured Google Sheet, without exposing unrestricted spreadsheet operations.

## 2. Target users

### Primary
- A small business owner, freelancer or operator who maintains contacts in a Google Sheet.
- A user of an MCP-compatible AI client who wants to find or add contacts conversationally.

### Secondary
- Developers evaluating how to build, secure, test and deploy a remote MCP server.
- Technical reviewers assessing MCP protocol integration and Google API engineering.

## 3. Example user workflows

1. A user asks an AI client to find a contact by name, email, phone number or company. The client invokes `search_contacts`; the server searches the configured worksheet and returns matching records.
2. A user asks the AI client to add a new contact. The client invokes `add_contact`; the server validates the fields, writes one record and returns a concise confirmation.
3. A user provides incomplete or invalid contact information. The server rejects the request with a clear validation error and does not write a row.
4. A user tries to add a contact whose email already exists. The server returns all matching candidates and field-by-field comparisons, without changing data. The AI client asks the user to select a target record and approve the exact proposed changes, or cancel. Only after explicit confirmation does the client invoke the enhancement operation.
5. Google authentication, permissions or API access fails. The server returns a safe, actionable error without exposing credentials or internal details.

## 4. Proposed contact data model

The initial worksheet uses a documented header row:

| Column | Meaning | Rule |
|---|---|---|
| `contact_id` | Server-generated stable identifier | Required; UUID |
| `name` | Contact's display name | Required |
| `email` | Email address | Optional; validated when present |
| `phone` | Phone number | Optional |
| `company` | Organisation | Optional |
| `notes` | Non-sensitive context | Optional |
| `created_at` | Creation timestamp | Server-generated UTC ISO 8601 |
| `updated_at` | Last modification timestamp | Server-generated UTC ISO 8601; initially equal to `created_at` |

At least one of email or phone must be supplied in addition to the required name. The server owns `contact_id` and `created_at`; callers cannot override them.

The first release assumes a single header row and a single configured worksheet. Header names and order must be validated rather than silently assuming arbitrary sheet layouts.

## 5. MVP capabilities

### Included
- MCP server implementing the supported protocol and remote Streamable HTTP transport.
- Authenticated remote endpoint.
- One configured Google spreadsheet and worksheet.
- `search_contacts` read operation.
- `add_contact` single-record write operation with normalized duplicate-email detection and idempotent retry handling.
- `enhance_contact` operation for user-confirmed enrichment of an existing contact.
- Input validation and bounded result size.
- Consistent tool result and error behavior.
- Automated unit and integration tests.
- Wrangler configuration for local Cloudflare Workers development, and setup/deployment documentation.
- Demonstration using synthetic contact data and an MCP-compatible client.

### Excluded
- Contact deletion or general-purpose update/edit operations. The only permitted mutation of an existing contact is the narrowly constrained, user-confirmed enrichment workflow.
- Bulk imports, exports or modifications.
- Arbitrary spreadsheet IDs, worksheet selection or Google Drive search supplied by the caller.
- Spreadsheet creation, formatting or formula editing.
- Multi-user tenancy, per-user OAuth consent or a web administration UI.
- LLM inference, prompt orchestration or model-provider integration inside the server.

## 6. Success measures

The MVP is successful when:
- An MCP client can discover and invoke exactly three tools (`search_contacts`, `add_contact` and `enhance_contact`) using the selected transport.
- Search returns correct matching synthetic records within a bounded result limit.
- Add writes one validated contact with server-generated metadata.
- Invalid requests do not modify the spreadsheet.
- Access is restricted to the configured spreadsheet and worksheet.
- Unauthenticated requests are rejected.
- Automated tests cover validation, normal behavior and important failure paths.
- A clean setup can be reproduced from the README without Claude API access.
- A demonstration can be run with an MCP-compatible client; model/API costs are separate from server operation.

## 7. Approved MVP decisions

The following decisions form the approved MVP baseline:

1. The initial data model and required contact fields.
2. Search semantics: case-insensitive partial matching across name, email, phone and company; default 20 results, maximum 100.
3. Duplicate handling: normalized exact email matching. Return every matching candidate; require target selection and explicit user confirmation before enhancement. Phone-only duplicate detection is deferred. Never silently merge or overwrite.
4. Transport: remote Streamable HTTP only for MVP; use localhost for development and testing.
5. Authentication: one server-side bearer token for the controlled demonstration plus a dedicated Google service identity restricted to the target sheet. This is not a multi-user authorization model.
6. Add idempotency: require a client-generated UUID idempotency key and derive a stable contact ID so a retry can detect an earlier successful append.
7. Deployment: one server instance because Google Sheets does not provide row-level compare-and-swap or unique constraints. In-process locking mitigates concurrent writes from this instance but does not guarantee atomicity against external edits.
   *Revised 2026-12-22:* the server runs as a Cloudflare Worker and all writes are serialized through one Durable Object ([ADR-004](../architecture/decisions/ADR-004-durable-object-write-coordinator.md), [ADR-005](../architecture/decisions/ADR-005-typescript-cloudflare-workers.md)). This still does not guarantee atomicity against external edits.

These are explicit design decisions, not hidden implementation assumptions.

## 8. Constraints

- No Claude API dependency.
- No credentials or private contact data in the public repository.
- No unrestricted Google Drive or spreadsheet access.
- No delete or bulk modification tools in the MVP.
- Keep the service independently deployable and suitable for the portfolio's shared hosting approach.
- Prefer low-cost infrastructure and Google API usage within applicable quotas.

## 9. Risks

| Risk | Mitigation |
|---|---|
| Service account credentials exposed | Secret injection at runtime; no credential files committed |
| MCP endpoint exposed publicly | HTTPS, bearer authentication, narrow tool surface and request limits |
| Wrong spreadsheet layout | Validate configured worksheet headers at startup or before operations |
| Duplicate contacts | Preview differences, require explicit confirmation, protect against stale updates and document concurrency limitations |
| Google API quota or transient failure | Bounded retries only for safe operations, timeouts and clear errors |
| Malicious or oversized tool input | Schema validation, length limits and bounded result counts |
| AI client interprets tool output incorrectly | Stable structured output and explicit tool descriptions |

## 10. Definition of project status

This brief defines a proposed MVP. It does not indicate that any code, Google integration, authentication or deployment has been implemented.
