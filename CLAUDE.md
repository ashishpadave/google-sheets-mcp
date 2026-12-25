# Claude Code project instructions

## Project

This repository contains an independently deployable portfolio POC: a model-independent MCP server for a configured Google Sheets contact register. The current platform is TypeScript on Cloudflare Workers, with Google Sheets as the contact store and a Durable Object planned to coordinate writes.

The goal is a small, useful and well-engineered demonstration. Do not add infrastructure or broaden the product without an approved issue.

## Start with the task; load context selectively

**Do not read the entire `docs/` tree, every ADR, or the full README at the start of a session.** Excessive documentation loading wastes context and obscures the relevant constraints.

For every implementation task:

1. Read the active GitHub issue, including its scope, acceptance criteria, dependencies and owner approval state.
2. Read only the documents listed below that are relevant to the task.
3. Follow links from those documents only when a specific detail is needed.
4. Inspect the relevant source files and tests before proposing or changing implementation.
5. If the issue is unclear or conflicts with an approved decision, stop and ask the owner. Do not infer a new requirement or silently amend an ADR.

The active issue and its approved acceptance criteria define the task scope. Approved requirements and accepted ADRs are authoritative for product and architecture constraints. Existing code and tests show current implementation conventions, but do not override approved requirements or ADRs.

## Documentation routing

| Task | Read first | Read only if needed |
|---|---|---|
| Any issue | The issue itself; relevant files/tests | Its explicitly listed dependencies |
| Contact domain, validation, IDs, fingerprints | `docs/requirements/requirements.md` (relevant FR); `docs/requirements/operational-limits.md` | `docs/architecture/architecture.md` domain section; ADR-003 |
| Google Sheets adapter or worksheet contract | Issue #24; relevant repository adapter code/tests | Requirements FR-02/FR-06; operational limits; architecture's Sheets section |
| MCP tools or contact workflows | Requirements FR-03, FR-04 and/or FR-08; acceptance criteria | Architecture component view; relevant domain/repository code and tests |
| Authentication, configuration or HTTP boundary | ADR-002; requirements FR-02/FR-05 and NFR-03 | Architecture configuration/auth sections; relevant code/tests |
| Write journal model or status transitions | ADR-004; active issue | Journal types/schemas/tests; operational limits only for referenced constraints |
| Durable Object, serialization, persistence or recovery | ADR-004; active issue | Wrangler config, generated Worker types and focused coordinator tests; ADR-005 |
| Runtime, dependencies or Worker compatibility | ADR-005; `package.json`; `wrangler.jsonc` | Architecture technology stack; relevant test/tool configuration |
| Deployment or Cloudflare resources | ADR-004 and ADR-005; deployment-specific issue | `docs/deployment/cloudflare-deployment.md` and current Cloudflare configuration |
| Tests, lint, formatting or build | `package.json`; relevant test/config files | `docs/development/testing.md` |
| GitHub workflow | `docs/development/github-workflow.md`; active issue/PR | Relevant issue or PR template |

Use the exact ADR file paths when opening an ADR. Do not read unrelated ADRs merely because they are listed in the table.

## Architecture guardrails

- TypeScript, strict type checking, Cloudflare Workers and the pinned dependencies in ADR-005.
- Official MCP TypeScript SDK and stateless Streamable HTTP.
- Google Sheets API through Worker-compatible `fetch`; service-account JWT signing uses Web Crypto.
- Zod (or the established schema-first convention) for runtime validation.
- Contact domain and application ports remain independent of Google/Sheets, MCP transport and Cloudflare infrastructure.
- The configured spreadsheet and worksheet are the only data boundary; callers cannot select arbitrary resources.
- All application writes must follow ADR-004. Do not introduce direct write paths that bypass the coordinator once it is implemented.
- No Node-only APIs in Worker runtime code; no Docker, PostgreSQL, Redis, Tunnel or Caddy for this project.
- Never log secrets, tokens, authorization headers or full contact records. Never blindly retry ambiguous writes.

These are guardrails, not a substitute for reading the relevant ADR when implementing a component.

## GitHub workflow and approval

Follow `docs/development/github-workflow.md` and the repository's installed Claude Code skills.

- Use `/execute-issue <number>` for an approved implementation issue and `/finalize-pr <number>` for finalization. Follow the skill instructions; do not reproduce their procedures here.
- Create a dedicated feature/fix branch from the latest `origin/main`. Never commit directly to `main`.
- Open a draft PR early and use `Refs #N` while implementation or review is ongoing.
- Keep the PR draft through review remediation. Reply to review comments and provide focused commits.
- Verify every acceptance criterion against the final branch and record exact test/check evidence.
- Change to `Closes #N` and mark ready only after implementation, review and final verification are complete.
- The repository owner alone authorises merge. Do not merge, push to main or close an issue without explicit approval for that action.
- A chat statement, passing test suite or AI review is not a substitute for owner approval recorded in the appropriate system of record.
- Never claim a GitHub action succeeded without checking the resulting GitHub state.

If a skill asks for owner approval or a design decision, present the question and wait. Do not treat an earlier approval for another issue as approval for the current one.

## Context and implementation discipline

- Keep each session focused on one issue. Do not preload future milestone issues or unrelated project history.
- Prefer targeted file reads, relevant test output and concise summaries over dumping entire documents or large command output into context.
- Do not reread documents already loaded unless their current version or a missing section matters.
- Implement only the approved issue scope. Split oversized work into separately approved issues rather than expanding the current issue.
- Add or update focused tests with each change. Run the relevant focused tests first, then the repository's complete check command before finalization.
- Do not claim completion merely because code was generated. Report what was implemented, what was tested, exact results and any remaining limitations.
- Do not modify requirements or accepted ADRs as an implementation convenience. Raise a proposed change for owner approval and record it through the repository workflow.

## Documentation maintenance

Keep this file short. It is a navigation and operating guide, not a second architecture specification. When documentation paths change, update only the affected routing links. Put detailed requirements and decisions in their existing authoritative documents, not here.
