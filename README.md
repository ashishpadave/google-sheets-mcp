# Google Sheets CRM MCP

A model-independent Model Context Protocol (MCP) server that exposes a small, controlled set of contact-management operations backed by a designated Google Sheet.

**Project status:** MVP 0.1 requirements approved; TypeScript/Cloudflare Workers architecture approved 2026-12-22. Implementation has not started.

> Independent portfolio demonstration; not a client engagement.

## Problem

Small teams often maintain contact records in Google Sheets. This project explores a controlled MCP interface that lets an MCP-compatible AI client search contacts, add contacts and propose user-confirmed enrichment without granting unrestricted spreadsheet access.

## MVP capabilities

- `search_contacts`: case-insensitive partial search across name, email, phone and company.
- `add_contact`: validate and add a contact; detect matching email addresses and return candidates/comparison details rather than silently merging.
- `enhance_contact`: update an explicitly selected existing contact only after user confirmation, filling blank fields by default and requiring explicit selection to replace populated values.
- Restrict access to one configured spreadsheet and worksheet.
- Require bearer-token authentication at the remote MCP endpoint.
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

## Documentation

- [Project brief](docs/requirements/project-brief.md)
- [Requirements](docs/requirements/requirements.md)
- [Acceptance criteria](docs/requirements/acceptance-criteria.md)
- [Operational limits](docs/requirements/operational-limits.md)
- [Architecture](docs/architecture/architecture.md)
- [Architecture decision records](docs/architecture/decisions/)
- [Architecture evidence](docs/architecture/evidence/): historical spike findings cited by ADR-004 and ADR-005, not the current implementation

## Status and next steps

The MVP requirements, tool contracts and Google Sheets consistency rules remain the functional baseline. Architecture documents and ADRs reflect the approved TypeScript/Cloudflare Workers direction.

Next:
1. Review the GitHub implementation backlog against the revised architecture.
2. Prepare Milestone 1.

## Licence

To be selected before public code implementation.
