# Google Sheets CRM MCP

A model-independent Model Context Protocol (MCP) server that exposes a small, controlled set of contact-management operations backed by a designated Google Sheet.

> Independent portfolio demonstration; not a client engagement. A completed MVP (0.1), not a production-grade transactional CRM.

## Problem

Small teams often maintain contact records in Google Sheets. This project explores a controlled MCP interface that lets an MCP-compatible AI client search contacts, add contacts and propose user-confirmed enrichment without granting unrestricted spreadsheet access.

## MCP tools

| Tool | What it does |
|---|---|
| `search_contacts` | Case-insensitive partial search across name, email, phone and company. Read-only |
| `add_contact` | Validates and adds a contact. If the email already exists, it returns the matching contacts with a comparison and writes nothing |
| `enhance_contact` | Updates one selected contact after the user confirms. It fills blank fields by default; replacing a value must be requested explicitly |

Every call is restricted to one configured spreadsheet and worksheet. Arguments, results and errors are in the [tool reference](docs/architecture/implementation-details.md#mcp-tools).

## Architecture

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

- **Stack:** TypeScript on Cloudflare Workers, the official MCP TypeScript SDK over stateless Streamable HTTP, Zod validation, and the Google Sheets API called with `fetch`, with service-account authentication using Web Crypto. The owner approved it on 2026-12-22 ([ADR-005](docs/architecture/decisions/ADR-005-typescript-cloudflare-workers.md)), replacing the original Node.js/Docker design and the interim Python Workers direction. No Docker, PostgreSQL, Redis, Cloudflare Tunnel or Caddy is used.
- **Writes** go through one Durable Object, which runs them one at a time, journals each write's intent and outcome, and reconciles ambiguous results instead of retrying them ([ADR-004](docs/architecture/decisions/ADR-004-durable-object-write-coordinator.md)). Contact data stays in Google Sheets; the Durable Object is not a CRM database.
- **Consistency limits.** Google Sheets provides no transactional writes and no row-level compare-and-swap. A delayed write may complete after reconciliation, and edits made directly in the spreadsheet are outside the coordinator's control. The design reduces consistency risks; it does not eliminate them and makes no transactional guarantee.

## Demonstration

The server is deployed at `https://google-sheets-crm-mcp.ashishpadave.workers.dev/mcp` with synthetic contacts. Every MCP request needs the bearer token; see [client setup](docs/deployment/client-setup.md). Walkthroughs: [search](docs/demo/search-contacts-demo.md), [add_contact](docs/demo/add-contact-demo.md) and [enhance_contact](docs/demo/enhance-contact-demo.md).

## Quick start

With Node.js 24, and no Cloudflare account:

```sh
npm ci          # install the exact locked dependencies
npm run check   # types, formatting, lint and tests; needs no credentials
npm run dev     # local Worker at http://localhost:8787
```

**Configuration:** `/mcp` rejects every request until a bearer token is configured, and tool calls also need the Google values. See [local development](docs/development/local-development.md#configuration).

## Security and data

- The MCP bearer token and Google service-account credentials are Cloudflare Worker secrets (a git-ignored `.dev.vars` file locally), never committed.
- The spreadsheet ID and worksheet name are fixed server-side configuration. Share only the demonstration spreadsheet with the service account.
- Public demonstrations use synthetic contact records. The server needs no LLM API key; the AI client supplies the model.

## Project status

**The MVP is complete.** All three tools are implemented, have automated coverage and were verified on the deployed endpoint with MCP Inspector and Claude Code ([results](docs/deployment/tool-verification.md)). It is not presented as production-ready. **Do not use the demonstration service for important business records.**

### Known limitations

- Google Sheets has no transactional writes, uniqueness constraints or row-level compare-and-swap. Direct spreadsheet edits can race with server writes.
- A write whose outcome remains `UNRESOLVED` blocks all later writes. Automatic reconciliation cannot resolve every ambiguous outcome.
- Operator `resolve` and `export` are not implemented, so a permanently unresolved entry may need manual intervention outside the application before writes can resume.
- The operator tool can only [list and inspect](docs/deployment/journal-administration.md) journal entries. It was verified on the isolated test Worker only, is disabled there again, and is not deployed to the demonstration Worker.
- One shared bearer token covers all three tools, with no per-user identity or authorization. Rate limiting is per isolate, not a global abuse-prevention control.
- The repository has no automated GitHub Actions CI workflow.

### Deferred work

None of this is a gate for MVP completion or the next implementation milestone.

1. **Operator recovery:** implement signed `resolve` and `export` ([ADR-006](docs/architecture/decisions/ADR-006-operator-journal-recovery.md), [design](docs/architecture/journal-recovery-design.md)), then decide whether recovery verification on the isolated test Worker is still worthwhile. Deploying to that Worker or changing its journal needs separate, explicit owner approval.
2. **Optional client walkthrough:** record a short natural-language session showing search, duplicate-aware addition and confirmed enhancement. This is presentation, not missing server functionality.
3. **Licence:** select one before presenting the repository as open source.

**Maintenance.** Future changes are limited to correctness and security fixes, documentation corrections, or separately approved scope. The demonstration Worker stays unchanged unless a specific deployment is explicitly approved. Do not extend the Sheets-specific journal and recovery subsystem merely to make this MVP appear production-grade. If stronger transactional guarantees are needed, build a separate implementation backed by a relational database and compare the persistence adapters, keeping the MCP contract and agent-facing experience consistent.

## Documentation

- **Requirements:** [project brief](docs/requirements/project-brief.md), [requirements](docs/requirements/requirements.md), [acceptance criteria](docs/requirements/acceptance-criteria.md), [operational limits](docs/requirements/operational-limits.md)
- **Architecture:** [overview](docs/architecture/architecture.md), [implementation details](docs/architecture/implementation-details.md), [decision records](docs/architecture/decisions/), [journal recovery design](docs/architecture/journal-recovery-design.md) (accepted; resolving is not implemented), [evidence](docs/architecture/evidence/README.md) (historical spike findings, not the current implementation)
- **Development:** [local development](docs/development/local-development.md), [testing](docs/development/testing.md), [GitHub workflow](docs/development/github-workflow.md)
- **Demos:** [search](docs/demo/search-contacts-demo.md), [add_contact](docs/demo/add-contact-demo.md), [enhance_contact](docs/demo/enhance-contact-demo.md)
- **Deployment:** [Cloudflare guide](docs/deployment/cloudflare-deployment.md), [client setup](docs/deployment/client-setup.md), [tool verification](docs/deployment/tool-verification.md), [journal persistence results](docs/deployment/journal-persistence-verification.md), [operator access proof](docs/deployment/journal-access-proof.md), [journal administration](docs/deployment/journal-administration.md)

## Licence

No licence is currently selected.
