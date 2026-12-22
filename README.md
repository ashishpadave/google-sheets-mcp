# Google Sheets CRM MCP

A model-independent Model Context Protocol (MCP) server that exposes a small, controlled set of contact-management operations backed by a designated Google Sheet.

**Project status:** MVP 0.1 requirements approved; TypeScript/Cloudflare Workers architecture approved 2026-12-22. Implementation has started: the Worker foundation and a stateless MCP endpoint are in place, with no CRM tools yet (see [Development](#development)).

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

## Development

Everything below runs locally. No Cloudflare account, Google credentials or network services are needed, and nothing is deployed.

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
| `GET /health` | `200 {"status":"ok"}`. Calls no external service |
| `POST /mcp` | MCP Streamable HTTP endpoint, stateless. No tools are registered yet |
| anything else | `404` with a JSON error |

Check it with an MCP client such as MCP Inspector (Streamable HTTP, URL `http://localhost:8787/mcp`), or with curl:

```sh
curl -s http://localhost:8787/mcp \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"curl","version":"0"}}}'
```

**How the MCP endpoint works.** It uses the official SDK's `createMcpHandler` and builds a new server instance for every request, so no session or protocol state is kept between requests.

- Clients on protocol revision 2026-07-28 are served without an initialization handshake.
- 2025-era clients send `initialize` and are served by the SDK's stateless fallback. No `Mcp-Session-Id` is issued, and `GET` and `DELETE` return `405`.
- Request bodies are limited to 32 KiB.
- There is no authentication yet. Bearer-token authentication arrives in a later issue, so do not expose `wrangler dev` beyond localhost.

### Test and check

```sh
npm test            # Vitest, running inside workerd
npm run typecheck   # strict TypeScript: Worker code, tests and tooling
npm run check       # generated types up to date + typecheck + tests
```

- Tests run inside the Workers runtime through [`@cloudflare/vitest-plugin`](https://developers.cloudflare.com/workers/testing/vitest-integration/), configured from `wrangler.jsonc`. They call the Worker's own `fetch` handler, and the MCP tests drive it with the official MCP client on both protocol paths. They need no credentials or network access.
- **Worker code cannot use Node.js-only APIs.** `tsconfig.json` checks `src/` against the generated `workerd` runtime types only, so `node:*` modules, `process` and `Buffer` fail to compile. The `nodejs_compat` flag is not enabled. Note that recent `workerd` releases expose some `node:*` modules even without it, so the type check is the guard. Tests and `vitest.config.ts` have their own configs ([`test/tsconfig.json`](test/tsconfig.json), [`tsconfig.node.json`](tsconfig.node.json)).
- [`worker-configuration.d.ts`](worker-configuration.d.ts) is generated. After changing `wrangler.jsonc`, run `npm run types` and commit the result. `npm run check` fails if the file is out of date.

### Project structure

```text
src/
  index.ts            Worker entry point; delegates to the router, no application logic
  http/router.ts      Routes /mcp and /health; JSON 404/405
  http/responses.ts   JSON response helpers for non-MCP routes
  mcp/handler.ts      Stateless MCP Streamable HTTP handler
  mcp/server.ts       Per-request MCP server factory; tools are registered here later
test/                 Vitest tests, run in workerd
wrangler.jsonc        Wrangler configuration (local development; no bindings)
```

Transport (`http/`, `mcp/handler.ts`) is kept apart from MCP server definition (`mcp/server.ts`). Application logic and the Google Sheets integration will live in their own modules as later issues add them.

### Deployment

Not part of the current work. There is no deploy script, and `wrangler.jsonc` disables `workers_dev` and preview URLs, so an accidental `wrangler deploy` (which needs a logged-in Cloudflare account) would still upload the Worker but publish no public address. Do not run it. Deployment and Cloudflare resources need their own approved issue.

## Documentation

- [Project brief](docs/requirements/project-brief.md)
- [Requirements](docs/requirements/requirements.md)
- [Acceptance criteria](docs/requirements/acceptance-criteria.md)
- [Operational limits](docs/requirements/operational-limits.md)
- [Architecture](docs/architecture/architecture.md)
- [Architecture decision records](docs/architecture/decisions/)
- [Architecture evidence](docs/architecture/evidence/): historical spike findings cited by ADR-004 and ADR-005, not the current implementation
- [GitHub workflow](docs/development/github-workflow.md): how issues, branches, pull requests, review and merge approval fit together, and the issue and PR templates

## Status and next steps

The MVP requirements, tool contracts and Google Sheets consistency rules remain the functional baseline. Architecture documents and ADRs reflect the approved TypeScript/Cloudflare Workers direction.

Milestone 1 is in progress. The TypeScript Worker foundation ([#16](https://github.com/ashishpadave/google-sheets-mcp/issues/16)) provides the project tooling, local `wrangler dev` execution, tests in the Workers runtime and a stateless MCP endpoint with no tools.

Next: the CRM tools, endpoint authentication and the Google Sheets integration, each in its own issue, built on this foundation.

## Licence

To be selected before public code implementation.
