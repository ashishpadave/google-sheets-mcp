# Google Sheets CRM MCP

A model-independent Model Context Protocol (MCP) server that exposes a small, controlled set of contact-management operations backed by a designated Google Sheet.

**Project status:** MVP 0.1 requirements approved. Implementation has not started.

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

## Hosting and technology direction

The deployment decision has changed from the original Node.js/Docker proposal.

**Approved direction for the implementation:**
- Python using Cloudflare's Python Workers runtime.
- FastMCP / Python MCP SDK, subject to a compatibility spike.
- MCP Streamable HTTP transport.
- Cloudflare Workers with Durable Objects where required by the selected MCP integration/session model.
- Google Sheets API using a dedicated service account.
- Pytest for automated tests.
- Cloudflare Workers Paid plan ($5/month base plan); usage beyond included allowances may incur additional charges.

The Worker will expose the public MCP endpoint. It will call Google Sheets directly; no laptop-hosted service, Cloudflare Tunnel, Caddy, Docker or PostgreSQL is planned for this POC.

Illustrative deployment shape:

```text
MCP-compatible AI client
        |
        | HTTPS / MCP Streamable HTTP
        v
Cloudflare Worker
        |
        | MCP implementation / session handling
        v
Durable Object (if required by validated SDK/runtime design)
        |
        | Google Sheets API
        v
Configured Google Spreadsheet
```

The exact Worker/Durable Object integration must be confirmed against the current Cloudflare Python MCP reference implementation before finalising the code structure. Durable Objects are stateful compute with storage, not a PostgreSQL replacement or the CRM data store.

## Security and demonstration data

- MCP bearer token stored as a Cloudflare secret.
- Google service-account credentials stored as Worker secrets/bindings; never committed.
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

## Status and next steps

The existing MVP requirements, tool contracts and Google Sheets consistency decisions remain the functional baseline. The hosting/runtime and implementation stack are being revised from TypeScript/Node.js/Docker to Python/Cloudflare Workers.

Before implementation:
1. Inspect the existing repository issues and update their technical assumptions.
2. Validate Cloudflare Python Workers + FastMCP + Streamable HTTP + Durable Objects using the official reference implementation.
3. Record the resulting architecture and implementation decisions in updated ADRs.
4. Continue implementation in a dedicated project conversation using the handoff document.

## Licence

To be selected before public code implementation.
