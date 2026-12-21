# Architecture evidence: historical spike findings

> **These are historical investigation results, not the current application implementation.** They are kept so that the evidence cited by [ADR-004](../decisions/ADR-004-durable-object-write-coordinator.md) and [ADR-005](../decisions/ADR-005-typescript-cloudflare-workers.md) can be read from the main repository. The approved decisions are the ADRs. Where a document here disagrees with an ADR, the architecture document or the requirements, those documents win.

> **Warning: do not implement reconciliation or recovery from these documents.** They record investigation findings, not the current application specification. Their historical reconciliation and "settling" guidance, including any wait-then-read procedure, is superseded by [ADR-004](../decisions/ADR-004-durable-object-write-coordinator.md). In particular:
>
> - A contact or write result that is absent after a waiting period, or across repeated reads, does **not** prove that an ambiguous write failed. A delayed write may still land.
> - An `UNRESOLVED` journal entry must never be cleared or moved to another status by automatic reconciliation. Only an explicit operator resolution can change it.
>
> [ADR-004](../decisions/ADR-004-durable-object-write-coordinator.md) is authoritative for the current reconciliation and recovery rules.

The issue #13 spike (Python on Cloudflare Workers) and the issue #14 validation work produced these documents on 2026-12-21 and 2026-12-22. Each file was copied unchanged on 2026-12-22, under a notice giving its original location and source. Spike source code, test harnesses, virtual environments, `node_modules`, caches and generated files were not copied. The spike directories were not modified.

## Documents

| Document | Original location | What it holds | Cited for |
|---|---|---|---|
| [technical-findings.md](technical-findings.md) | `spikes/cloudflare-python-workers/findings/` | Interim findings for Phases B1 to D of the Python Workers spike: the custom lifecycle adapter, SDK version constraints, stateless Streamable HTTP, and Google service-account sign-in with Web Crypto in local `workerd` | ADR-005: Python Workers were viable but costly; Web Crypto service-account authentication works in `workerd` |
| [phase-e-architecture-evaluation.md](phase-e-architecture-evaluation.md) | `spikes/cloudflare-python-workers/findings/` | Phase E evaluation of the architecture options, including the duplicate-append risk of `add_contact` and the queue that prevented duplicates | ADR-004: serialized writes; ADR-005: language and runtime choice |
| [cloudflare-workers-architecture-comparison.md](cloudflare-workers-architecture-comparison.md) | `spikes/cloudflare-python-workers/findings/` | Python against TypeScript on Workers, each with one Durable Object writer. Includes the throwaway TypeScript probe and the concurrent-add results | ADR-004: a Durable Object without an explicit queue wrote duplicates, and one with a queue wrote exactly one row; ADR-005: the TypeScript recommendation |
| [typescript-workers-deployment-validation-plan.md](typescript-workers-deployment-validation-plan.md) | `spikes/cloudflare-python-workers/findings/` | The validation plan for TypeScript Workers with one Durable Object writer. **A plan, not results:** nothing it describes had been built or run against Google when it was copied | ADR-004: the design of the coordinator, journal and residual risks it proposed to validate |

## Evidence labels

The documents label each claim. The labels differ slightly between documents, and each document defines its own. In short: **demonstrated** claims were observed in local `workerd` only, never in a Cloudflare deployment. **Official documentation** claims were read on the date stated. **Inference** and **untested assumption** claims are not evidence of behaviour. The TypeScript probe used a fake sheet, not Google Sheets.

## Not copied

- `spikes/cloudflare-python-workers/README.md` and `CLAUDE.md`: working instructions for the spike, not findings.
- `spikes/typescript-workers-validation/step-1-google-api/*.md`: the specification, resource list and owner review for a Google Sheets API test harness. The harness had not been run against Google, so these documents contain no findings.

## Where the originals are

- `technical-findings.md` is committed at `5690f36`, which is on the branches `spike/issue-13-cloudflare-python-workers` and `test/issue-14-google-sheets-validation`.
- The other three documents were never committed. They are preserved in the local stash `419c528` ("preserve: issue-14 findings docs + frozen TS validation harness") and in the local backup taken on 2026-12-22.
