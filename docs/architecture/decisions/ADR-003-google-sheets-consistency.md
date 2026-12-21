# ADR-003: Use Google Sheets as a bounded POC store with explicit consistency limitations

- **Status:** Accepted; partially superseded by [ADR-004](ADR-004-durable-object-write-coordinator.md) (2026-12-22)
- **Date:** 2026-12-17

## Context

The project demonstrates a narrow contact-management workflow backed by an existing Google Sheet. The MVP should remain inexpensive and simple, but must not claim database guarantees that Google Sheets does not provide.

## Decision

Use the Google Sheets API behind a repository adapter. Operate on one configured worksheet with a fixed, validated header schema. Bound the number of rows read and run one application instance.

For `add_contact`, require a client-generated UUID idempotency key. Derive the stable contact ID as UUID v5 from a fixed application namespace and that key. Before appending, check whether the derived contact ID already exists. If it exists with the same normalized request payload, return the existing contact; if the payload differs, return an idempotency conflict. Use an in-process write lock to serialize add operations handled by this process.

For enhancement, require an opaque SHA-256 fingerprint of the contact ID, editable field values and `updated_at`, returned during preview; re-read the row and recalculate the fingerprint before writing. This detects manual edits that do not update the timestamp. Use an in-process per-contact lock. On an ambiguous timeout, reconcile by reading the record; do not blindly retry the write.

Document that Google Sheets does not provide unique constraints or row-level compare-and-swap. These measures reduce accidental duplicate writes and stale updates but do not guarantee atomicity against external edits or other server instances.

## Consequences

- No database server, migrations or additional infrastructure are needed for the POC.
- Deterministic contact IDs allow a retry to detect an earlier successful append.
- The client must preserve and reuse the idempotency key for retries of the same logical add.
- Single-instance deployment is a deliberate MVP constraint.
- Concurrent external edits can still race with the server's read/check/write sequence.
- If stronger consistency, scale or multi-user writes become requirements, replace the persistence adapter with a transactional database rather than layering complex workarounds onto Sheets.

## Amendment — 2026-12-22

[ADR-004](ADR-004-durable-object-write-coordinator.md) supersedes the parts of this decision that assumed one application process:
- "run one application instance";
- the in-process write lock for add operations;
- the in-process per-contact lock for enhancement;
- the consequence "single-instance deployment is a deliberate MVP constraint".

All writes are now serialized through one Durable Object with a persistent journal. The rest of this decision is retained unchanged: Google Sheets as the bounded store behind a repository adapter, the validated fixed header schema, the row bound, deterministic UUID v5 contact IDs from client idempotency keys, the SHA-256 record fingerprint for stale-preview detection, reconcile-by-reading after ambiguous timeouts with no blind retries, and the documented absence of unique constraints and row-level compare-and-swap. The text above is kept as originally recorded.
