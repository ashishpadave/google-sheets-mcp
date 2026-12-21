# New-chat handoff — Google Sheets CRM MCP

> **Superseded (2026-12-22).** This handoff records the interim Python/Cloudflare Workers direction and is kept for history. The approved direction is TypeScript on Cloudflare Workers with a Durable Object write coordinator. See [ADR-005](../architecture/decisions/ADR-005-typescript-cloudflare-workers.md), [ADR-004](../architecture/decisions/ADR-004-durable-object-write-coordinator.md) and the [architecture](../architecture/architecture.md).

**Repository:** https://github.com/ashishpadave/google-sheets-mcp  
**Default branch:** `main`  
**Status at handoff:** Requirements and initial architecture were approved for a Node.js/Docker design. The hosting and implementation stack have now been changed by owner decision. Application implementation has not started.

## Purpose of this conversation

Continue POC #001 in a fresh conversation. This is a portfolio learning exercise, not a client delivery. The goal is to understand MCP and AI tool use, make sound engineering decisions, implement a working example and document what was learned. Keep the process practical and explanations brief. Avoid client-delivery ceremony or unnecessary requirements expansion.

## Functional baseline — retain

Build a model-independent MCP server backed by one configured Google spreadsheet and worksheet.

Tools:
- `search_contacts`: case-insensitive partial search across name, email, phone and company.
- `add_contact`: add a validated contact. Require idempotency key. If email matches existing records, return all candidates and a field-level comparison; do not silently reject useful new information or auto-merge.
- `enhance_contact`: user-confirmed enrichment of a selected record. Fill blank fields by default; replacing populated fields requires explicit field selection. Check a record fingerprint to detect stale previews and require a fresh preview if stale.

Important design principles already discussed:
- The AI model decides when to request a tool; the MCP client translates that intent into MCP calls.
- MCP server exposes capabilities; it does not contain or call an LLM.
- User intent is not authorisation. The client must present exact proposed changes and obtain explicit user confirmation before invoking the write operation. The server also requires `confirm: true` and validates the constrained update.
- The server owns validation, business rules, Google API integration and safe error mapping.
- Google Sheets is the business data store for this POC. It is not transactional; document limits and do not claim database-grade concurrency.
- No delete, bulk operations, arbitrary sheet access, general Drive browsing, custom chat UI, multi-tenant SaaS or LLM API integration in MVP.

Refer to existing requirements and acceptance criteria in `docs/requirements/` for detailed fields and behavior. Preserve them unless an implementation finding justifies a deliberate change.

## Hosting/technology decision — latest owner decision

Use **Cloudflare Workers with Python** for this project. User has the Cloudflare Workers Paid plan ($5/month base plan). Do not spend time implementing a Docker/laptop alternative or comparing hosting platforms; comparison can wait.

Target direction:
- Python on Cloudflare Workers.
- FastMCP / Python MCP SDK.
- MCP Streamable HTTP.
- Durable Objects if required by the validated Cloudflare Python MCP integration for session/state handling.
- Google Sheets API.
- Pytest.
- Cloudflare Worker secrets/bindings for bearer token and Google service-account credentials.

Expected request path:
```text
MCP client
  -> HTTPS Worker endpoint
  -> MCP/FastMCP handling (Durable Object integration if required)
  -> Google Sheets API
  -> configured spreadsheet
```

No laptop hosting, Cloudflare Tunnel, Caddy, Docker or PostgreSQL for this POC. Durable Objects are stateful compute/storage, not a relational CRM database. Do not introduce PostgreSQL unless a demonstrated requirement emerges.

## Critical architecture validation before coding

Do not assume the earlier proposed architecture is already proven. Inspect Cloudflare's current reference implementation:
https://github.com/cloudflare/ai/tree/main/demos/python-workers-mcp

Validate:
1. Current Python Worker entry point and project tooling (`pywrangler`, `uv`, `wrangler` configuration).
2. How FastMCP is hosted and how Streamable HTTP requests are dispatched.
3. Whether/how the example uses Durable Objects, including bindings/migrations and per-session/object behavior.
4. Python package compatibility under the Workers/Pyodide runtime. Check Google API client dependencies carefully; if unsupported/heavy, evaluate direct HTTPS calls to Google APIs or another compatible auth approach rather than assuming the standard client works.
5. How to store and access secrets safely.
6. How to run local dev, tests and deploy on the Workers Paid plan.
7. Public endpoint path and compatibility with an MCP client.

Use the reference as a learning aid, not blindly as a template. Pin the exact dependency/runtime versions once verified. Record conclusions in an ADR and update architecture docs.

## Repository state observed during handoff

Repository tree currently contains:
- `README.md`
- `docs/requirements/project-brief.md`
- `docs/requirements/requirements.md`
- `docs/requirements/acceptance-criteria.md`
- `docs/requirements/operational-limits.md`
- `docs/architecture/architecture.md`
- ADR-001 Streamable HTTP
- ADR-002 Authentication
- ADR-003 Google Sheets consistency

No `CLAUDE.md` exists on the default branch at the time checked. Existing README and architecture still mention TypeScript/Node.js/Docker and need alignment (README update is being made alongside this handoff; architecture/ADRs and implementation issues still need review). Existing implementation tracking is issue #1 plus issues #2–#12; inspect their current content before changing them.

## Working style and process

- Keep explanations concise, teach concepts when they matter to the next decision.
- This is for understanding the project, AI tool-use workflow and engineering process—not maximising feature scope.
- Explain the responsibility split: model chooses tools, MCP client performs protocol interaction, MCP server runs business logic, Google APIs provide persistence access.
- Use the user's existing Python/WSL2 environment, but create an isolated project environment.
- Do not claim code/deployment functionality is complete until tests and live validation prove it.
- Update GitHub issues to reflect Python/Workers rather than Node/Docker.
- Use Claude Code as implementation assistant; ChatGPT supports architecture, issue preparation and code review; user makes engineering decisions and validates.

## Immediate next action in the new conversation

Start by confirming the README update and reading this handoff. Then inspect the Cloudflare Python MCP example and current issues. Produce a short compatibility/architecture finding, update the architecture document and relevant ADRs, and only then revise the implementation backlog.
