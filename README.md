# Google Sheets CRM MCP

A model-independent Model Context Protocol (MCP) server that exposes a small, controlled set of contact-management operations backed by a designated Google Sheet.

**Project status:** MVP 0.1 baseline approved — implementation not yet started.

> This is an independent portfolio demonstration inspired by practical business workflows. It is not a client engagement.

## Problem

Small teams often maintain contact records in Google Sheets because it is familiar, inexpensive and easy to share. However, finding and adding records through conversational AI requires a controlled integration that exposes useful operations without granting an AI client unrestricted spreadsheet access.

This project explores a narrow, auditable MCP interface for searching, adding and user-confirmed enrichment of contacts in one explicitly configured Google Sheet.

## MVP scope

- Search contacts using a text query.
- Add a contact after validating its fields.
- Detect matching email addresses and present a field-by-field comparison before any duplicate-related change.
- Enrich an existing contact only after explicit user confirmation; fill missing fields by default and require explicit selection to replace populated values.
- Restrict the server to one configured spreadsheet and one configured worksheet.
- Expose only explicitly implemented MCP tools.
- Protect the remote MCP endpoint with bearer-token authentication and HTTPS in deployment.
- Keep the MCP server independent of any particular model or AI vendor.

## Explicit non-goals

- Delete, bulk edit or arbitrary spreadsheet operations.
- Silent duplicate merges or automatic overwrites.
- General-purpose Google Drive browsing or file management.
- Spreadsheet creation, formatting, formulas or chart management.
- Multi-tenant account management or a user-facing CRM UI.
- Dependence on Claude API or any paid LLM API.

## Documentation

- [Project brief and problem definition](docs/requirements/project-brief.md)
- [Functional and non-functional requirements](docs/requirements/requirements.md)
- [MVP acceptance criteria](docs/requirements/acceptance-criteria.md)
- [Approved operational limits](docs/requirements/operational-limits.md)
- [Proposed architecture](docs/architecture/architecture.md)
- [Architecture decision records](docs/architecture/decisions/)

The MVP requirements and architecture baseline are approved. The application is not implemented yet.

## Planned technology direction

- TypeScript and Node.js.
- Official MCP TypeScript SDK.
- Streamable HTTP transport for remote access.
- Zod for runtime input validation.
- Google Sheets API with a dedicated service identity.
- Vitest for automated tests.
- Docker for reproducible packaging and deployment.

These are proposed choices, not implemented functionality.

## Security and demonstration data

The server will use a dedicated Google identity with access only to the demonstration spreadsheet. Credentials and bearer tokens must never be committed. Public demonstrations will use synthetic contact records.

## Current status

The MVP 0.1 requirements and architecture baseline are approved. No application functionality is implemented or verified yet.

Implementation tracking: [MVP 0.1 GitHub issue](https://github.com/ashishpadave/google-sheets-mcp/issues/1), with sequenced implementation issues #2–#12. The proposed MCP tool surface is `search_contacts`, `add_contact` and `enhance_contact`. The repository currently contains project definition and requirements documentation only.

## Licence

To be selected before public code implementation.
