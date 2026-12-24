# ADR-004: Coordinate all writes through one Durable Object

- **Status:** Accepted
- **Date:** 2026-12-22
- **Supersedes:** The single-instance and in-process locking parts of [ADR-003](ADR-003-google-sheets-consistency.md)
- **Related:** [ADR-005](ADR-005-typescript-cloudflare-workers.md), [Architecture](../architecture.md), [Operational limits](../../requirements/operational-limits.md), [Spike evidence](../evidence/README.md)
- **Extended by:** [ADR-006](ADR-006-operator-journal-recovery.md) (2026-12-24): the operator resolution mechanism, fixed resolution decisions and retention of resolution records. Accepted, not implemented

## Context

ADR-003 relied on one long-running server process and an in-process write lock to serialize the check-then-write sequences for `add_contact` and `enhance_contact`. ADR-005 moves the application to Cloudflare Workers. There, requests are handled by many short-lived isolates with no shared memory and no guarantee that two requests reach the same isolate. An in-process lock therefore protects nothing.

Google Sheets still provides no transactions, unique constraints or row-level compare-and-swap. Without coordination, two concurrent `add_contact` calls for the same email can both pass the duplicate check and both append. A Sheets write that times out may or may not have been applied.

Spike evidence (issues #13 and #14) showed, in local `workerd` against a simulated sheet:
- A Durable Object without an explicit queue still wrote up to 10 rows for 10 simultaneous adds of one contact. Other requests run while the object awaits an outbound `fetch()`.
- A Durable Object with a queue inside it wrote exactly one row.

The findings are kept as historical evidence in [`docs/architecture/evidence/`](../evidence/README.md), chiefly the [architecture comparison](../evidence/cloudflare-workers-architecture-comparison.md#scenario-results) and the [Phase E evaluation](../evidence/phase-e-architecture-evaluation.md). They were not produced by a Cloudflare deployment or against Google Sheets. Where the evidence documents describe a "settling" procedure that treats a write as not applied because it is absent after a waiting period, this ADR supersedes them: see [Reconciling a `PENDING` entry](#reconciling-a-pending-entry).

## Decision

### Single coordinator

One Durable Object instance coordinates every write for the configured spreadsheet. Its name is derived from the configured spreadsheet ID and worksheet name, so all Worker isolates address the same instance. That identity must stay stable across deployments ([Durable Object identity and persistence](#durable-object-identity-and-persistence)). Contact data stays in Google Sheets. The Durable Object is not a CRM data store.

The Worker handles authentication, request limits, MCP protocol handling, input validation and `search_contacts` reads directly against Google Sheets. It forwards `add_contact` and `enhance_contact` to the Durable Object after validation.

### Serialized execution

The Durable Object executes writes one at a time through an explicit queue or mutex. It does not rely on the runtime's input gates, which do not hold other requests out while an outbound `fetch()` is pending. The duplicate check, idempotency check, fingerprint check and Sheets write for one operation all run inside the same critical section. The data each check relies on is re-read inside that section.

### Persistent minimal journal

The Durable Object keeps a small journal in its own durable storage. One entry per write operation records:
- operation ID, operation type and status;
- `contact_id` and, for adds, the idempotency key;
- a payload hash: SHA-256 of the canonical serialization of the complete contact exactly as the operation writes it (all eight worksheet columns, including server-set values), the same for adds and enhancements. For an enhancement it is an audit value only;
- for enhancements, the expected post-write record fingerprint, which reconciliation uses;
- timestamps and an attempt count;
- reconciliation observations recorded for the operator, and, once an operator resolves the entry, the [resolution record](#resolution-record).

The journal does not store contact field values. It records intent and outcome only.

Statuses: `PENDING`, `SUCCEEDED`, `FAILED` and `UNRESOLVED`. An entry is written as `PENDING` and persisted **before** the Sheets write request is sent. Only the transitions listed under [Status transitions](#status-transitions) are permitted.

`SUCCEEDED` and `FAILED` entries reached automatically are pruned after a bounded retention period fixed during implementation. An entry resolved by an operator keeps its resolution record and is not removed by that routine pruning; how long resolution records are retained is decided with the Milestone 2 administrative mechanism. `PENDING` and `UNRESOLVED` entries are never pruned, expired or discarded automatically. Add idempotency does not depend on the journal, because the deterministic contact ID in the sheet remains the durable evidence of a completed add (ADR-003).

### Idempotency and reconciliation

- `add_contact` keeps ADR-003's deterministic UUID v5 contact ID derived from the client's idempotency key.
- An ambiguous write is **never blindly retried**, neither by the coordinator nor as a side effect of reconciliation or recovery. Reconciliation only reads the sheet.

#### Outcome of a request in flight

- A definite success response from Google marks the entry `SUCCEEDED`.
- A definite rejection showing that the request was not applied (for example, a validation, permission or schema error returned by Google before the request could apply) marks it `FAILED`.
- Any other outcome is ambiguous: a timeout, a lost connection, an error after the request may have been applied, or an interruption of the coordinator. The entry stays `PENDING` and is reconciled.

#### Reconciling a `PENDING` entry

A `PENDING` entry is reconciled immediately after an ambiguous in-flight outcome. A `PENDING` entry left by an interrupted operation (eviction, restart or deployment) is reconciled when the coordinator next runs, before any new write executes. Reconciliation re-reads the sheet and applies exactly one rule:

| Evidence found | New status |
|---|---|
| Evidence that the operation completed successfully | `SUCCEEDED` |
| Evidence that the operation definitely failed | `FAILED` |
| Neither: the outcome is ambiguous | `UNRESOLVED` |

What counts as evidence depends on the operation:

- **Add.** *Success:* a row with the expected `contact_id` whose values match the journaled payload hash. *Definite failure:* a recorded definite rejection from Google, or a durable record, written before dispatch, showing that the append request was never sent. *Ambiguous:* everything else, including a row with the expected `contact_id` but a different payload.
- **Enhance.** *Success:* the target contact, located by `contact_id`, exists, shows the intended field changes, and has a fingerprint equal to the journaled expected post-write fingerprint. *Definite failure:* as for add. *Ambiguous:* everything else, including a target that still shows its pre-write values, a target that is missing, or the intended values present alongside other, unexpected changes.

Absence is not evidence of failure. The coordinator must never conclude that an append failed because the expected `contact_id` is missing from a reconciliation read, however many reads show it missing and however long it has waited: a delayed write may still land. The same applies to an enhancement whose target still shows its pre-write values. How the "never sent" record is kept is fixed during implementation. Without such a record, an interrupted operation whose request may have been sent can only become `SUCCEEDED` or `UNRESOLVED`.

#### `UNRESOLVED` entries

- Automatic reconciliation **never changes the status** of an `UNRESOLVED` entry.
- The coordinator may re-read the sheet for an `UNRESOLVED` entry and record what it observed, with the time, as a diagnostic for the operator. An observation cannot resolve the entry, even one that looks like evidence of success or failure.
- Only an explicit, audited [operator resolution](#operator-recovery) moves an entry out of `UNRESOLVED`.

#### Status transitions

| From | To | By | Condition |
|---|---|---|---|
| (new) | `PENDING` | Coordinator | Persisted before the Sheets write is sent |
| `PENDING` | `SUCCEEDED` | Coordinator | Definite success response, or evidence of success on reconciliation |
| `PENDING` | `FAILED` | Coordinator | Definite rejection, or evidence of definite failure on reconciliation |
| `PENDING` | `UNRESOLVED` | Coordinator | Outcome ambiguous on reconciliation |
| `UNRESOLVED` | `SUCCEEDED` or `FAILED` | Operator only | Explicit resolution with a complete resolution record |

No other transition is permitted. `SUCCEEDED` and `FAILED` are final.

### Failure handling: unresolved operations block writes

An operation whose outcome is unknown is held in the journal as `UNRESOLVED`. For the MVP:

- **An unresolved operation blocks all subsequent writes.** While any entry is `UNRESOLVED`, the coordinator rejects every new `add_contact` and `enhance_contact` with a safe `WRITE_UNRESOLVED` error, whatever contact it targets. Reads are unaffected. This is deliberately conservative for a low-volume demonstration.
- A retried add with the same idempotency key as an unresolved entry returns `WRITE_UNRESOLVED`. It never appends again.
- **The blocking state does not expire.** The coordinator must not expire, time out, prune or discard an unresolved entry, however long it has existed.
- **Resolution requires an explicit operator action.** Only an operator, following the [recovery procedure](#operator-recovery), moves an entry out of `UNRESOLVED`.
- **Restarts do not clear it.** The journal is in the Durable Object's durable storage, so an unresolved entry survives eviction, restart and redeployment. The application must not silently clear, reset or reinitialize it at startup or during any other routine processing.
- Sheets write calls use the approved 10-second timeout and are not retried automatically.

### Durable Object identity and persistence

The journal is the only record of a write whose outcome is unknown, so losing it, or losing access to it, could silently lift the write block. Therefore:

- **The journal must survive** Worker isolate restarts, Durable Object eviction and reactivation, and normal Worker deployments. It is held in the Durable Object's durable storage, never only in memory, and a journal write is confirmed durable before the Sheets request it guards is sent.
- **The coordinator's identity must stay stable.** Normal deployments and upgrades must keep the same Worker script, Durable Object class, binding and namespace, and must address the object by the same deterministic name. The name is derived only from the configured spreadsheet ID and worksheet name. It must not include a version, deployment ID, timestamp or other value that changes between deployments.
- **Normal upgrades must not create a new coordinator.** A deployment must not introduce a new coordinator class, namespace or naming scheme in a way that leaves existing journal entries in an object the application no longer addresses. Doing so would hide `PENDING` and `UNRESOLVED` entries and re-enable writes without reconciliation or operator resolution.
- **Changing the configured spreadsheet ID or worksheet name** addresses a different coordinator. It is a reconfiguration, not a normal upgrade. Before it, an operator must confirm that the existing coordinator holds no `PENDING` or `UNRESOLVED` entry.
- **Namespace migrations and destructive storage changes require explicit migration planning and verification.** This covers renaming, deleting or transferring the Durable Object class (Wrangler's `renamed_classes`, `deleted_classes` and `transferred_classes` migrations), moving the class to another script, changing its storage backend, and any journal schema change that existing entries cannot be read under. Such a change needs a written plan for carrying every journal entry across, and verification, first in a non-production environment and then after deployment, that every `PENDING` and `UNRESOLVED` entry is still present, readable and still blocking writes. The initial migration that creates the class is expected once.
- Journal schema changes made in normal upgrades must remain able to read entries written by earlier versions.

Cloudflare's documented guarantees for Durable Object storage across eviction and deployment must be confirmed in a deployed test. They cannot be established in local development.

### Operator recovery

To restore write availability after an unresolved operation, an operator must:

1. **Inspect the unresolved journal entry:** its operation ID and type, `contact_id`, idempotency key for an add, payload hash, expected post-write fingerprint for an enhancement, timestamps, attempt count, and any observations recorded by reconciliation.
2. **Inspect the corresponding Google Sheet:** for an add, whether a row with the expected `contact_id` exists, and whether other rows share its email; for an enhancement, the current values of the target row and whether its fingerprint matches the expected post-write fingerprint. Google may still apply a request long after the client timed out. Google's documentation stated a maximum Sheets API processing time of 180 seconds when the spike was carried out ([evidence](../evidence/cloudflare-workers-architecture-comparison.md#settling)). That figure is a documented operational limit, not an architectural guarantee: it must be reverified against current Google documentation during implementation, it does not bound time in transit, and Google does not promise that a timed-out request was not applied. Waiting for that period, or any period, does not by itself establish that a write failed. Elapsed time is one input to the operator's judgement, not evidence of the outcome.
3. **Determine the operation outcome where possible:** applied, not applied, or still undeterminable. If the sheet is in an unacceptable state, such as a duplicate row or a partially applied change, the operator corrects the sheet directly before resolving.
4. **Explicitly resolve the operation:** set the final status to `SUCCEEDED` (the write was applied) or `FAILED` (it was not applied, or the operator has corrected the sheet so that the operation can be treated as not applied), and record a complete [resolution record](#resolution-record). Resolving an entry as `FAILED` while its outcome is still undeterminable is an operator decision that accepts the residual risk below.
5. **Restore write availability:** confirm that no other entry is `UNRESOLVED`. The coordinator accepts writes again only when no unresolved entry remains.

#### Resolution record

Every operator resolution is auditable. The resolution is refused unless it records all of:

- **Operator identity:** who resolved the entry. The shared MCP bearer token is not an operator identity.
- **Resolution timestamp.**
- **Previous status:** always `UNRESOLVED`.
- **New status:** `SUCCEEDED` or `FAILED`.
- **Resolution decision:** the operator's determination, such as "applied", "not applied" or "undeterminable, resolved as failed after correcting the sheet".
- **Reason or supporting evidence:** what the operator inspected and relied on, including any correction made to the sheet.
- **Explicit acceptance of responsibility:** an affirmative acknowledgement by the operator that they accept responsibility for the resolution and its residual risk. It is never implied or defaulted.

The resolution record stores no contact field values. It is kept with the journal entry and is not altered after it is written.

**Mechanism.** No administrative API, HTTP route or MCP tool for resolution is implemented now. Resolution must never be exposed as an MCP tool, or through the public Worker endpoint authenticated only by the MCP bearer token. A restricted local administrative mechanism for inspecting and resolving journal entries, which must capture the resolution record above, will be designed during Milestone 2. Until then, the blocking behaviour is implemented and tested, but the application provides no means to resolve an unresolved entry.

## Alternatives considered

| Alternative | Reason not chosen |
|---|---|
| In-process lock in the Worker | Isolates do not share memory. It protects nothing across requests. |
| Durable Object without an explicit queue | Requests interleave during outbound `fetch()`. The spike produced up to 10 duplicate rows. |
| One Durable Object per contact | The email duplicate check spans all contacts, so per-contact objects cannot serialize it. |
| Relational database (PostgreSQL, D1) as the source of truth | Changes the approved data store and adds infrastructure. ADR-003 already says to replace the adapter rather than work around Sheets if stronger guarantees are needed. |
| Asynchronous queue service | Adds infrastructure and turns synchronous tool results into deferred outcomes. |
| No coordination, document the risk | Duplicate appends under ordinary concurrent use would contradict the approved duplicate-detection requirement. |

## Residual consistency risks

This design reduces consistency risks among the application's own writes. It cannot eliminate them, and it does not provide transactional guarantees.

- Google Sheets does not provide transactional writes.
- Google Sheets does not provide row-level compare-and-swap. An enhancement locates the row and writes to it in two separate calls.
- A delayed write may complete after reconciliation has run. This is why ambiguous outcomes become `UNRESOLVED` rather than `FAILED`. If an operator resolves an entry as `FAILED` and the write later lands, a duplicate row or an overwritten value is possible.
- Google's documented maximum processing time is an operational limit that may change, not a guarantee that a request will never be applied after it.
- External spreadsheet modifications (manual edits, row inserts or deletes, other integrations) are outside the Durable Object's coordination. They can race with any read-check-write sequence, including by shifting the row an enhancement targets. The fingerprint check narrows this window but cannot close it.
- The Worker and the Durable Object run in the same script and share the Google credentials. "All writes go through the coordinator" is enforced by code structure and tests, not by an access boundary.
- A deployment that changes the coordinator's identity or namespace without a migration plan would make the journal inaccessible and silently lift the write block.
- Platform behaviour during deployments or restarts must be checked against Cloudflare's documented Durable Object guarantees in a deployed test. It cannot be established in local development.

## Consequences

- One additional component (one Durable Object class and binding) with a small amount of durable state. No database, queue service or external lock.
- Write throughput is limited to one Sheets write at a time. This is acceptable for the approved limits (60 requests per minute, 5,000 rows).
- Writes depend on the Durable Object being available. Reads do not.
- An unresolved write blocks all further writes until an operator resolves it. This trades availability for safety. Until the Milestone 2 administrative mechanism exists, an unresolved entry leaves writes unavailable.
- The Durable Object class, binding, namespace and naming scheme become a compatibility commitment: changing them is a planned migration, not a routine edit.
- The coordinator is not used for rate limiting. Rate limiting stays in the Worker, approximate and per isolate (ADR-005), so that it adds no Durable Object call.
- Tests must cover: concurrent adds of the same contact; ambiguous add and enhance outcomes; delayed writes; reconciliation of an interrupted `PENDING` entry to each of `SUCCEEDED`, `FAILED` and `UNRESOLVED` using operation-specific evidence; that an add whose contact is absent from a reconciliation read becomes `UNRESOLVED`, not `FAILED`; that no ambiguous write is retried; that an `UNRESOLVED` entry survives a restart, is never expired, cleared or changed by automatic reconciliation, and blocks writes to any contact; and, in a deployed test, that the journal survives eviction and redeployment.
