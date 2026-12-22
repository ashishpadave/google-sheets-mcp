/**
 * Journal retention (ADR-004, "Persistent minimal journal"), as approved by
 * the owner on PR #38 (issue #34).
 *
 * Eligible: a `SUCCEEDED` or `FAILED` entry with no operator resolution
 * (the coordinator reached the status automatically) whose `updated_at` is
 * at least 30 days in the past.
 *
 * Never eligible, whatever their age: `PENDING` and `UNRESOLVED` entries,
 * and operator-resolved entries, whose retention is decided with the
 * Milestone 2 administrative mechanism.
 *
 * The coordinator prunes inside the write critical section, only once the
 * `UNRESOLVED` check and `PENDING` reconciliation have let the write
 * proceed, and before it journals the new operation. A blocked write prunes
 * nothing. There is no alarm or background job.
 *
 * The journal is diagnostic only. Add idempotency does not depend on it:
 * the deterministic `contact_id` in the sheet is the durable evidence of a
 * completed add (ADR-003).
 */
import type { JournalEntry } from "../../domain/journal";

/** Approved retention period: 30 days after an entry last changed. */
export const JOURNAL_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Most entries one write prunes. Cloudflare documents a limit of 128 keys
 * for one Durable Object storage `delete(keys)` call (local workerd with
 * SQLite storage did not enforce it), so each write prunes with a single
 * delete within that limit; a larger backlog shrinks by up to this many
 * entries per write, oldest first.
 */
export const JOURNAL_PRUNE_BATCH_LIMIT = 128;

/**
 * Operation IDs of the entries to prune at `nowMs`: eligible entries (see
 * above), oldest `updated_at` first, at most `limit` of them.
 */
export function selectPrunableEntries(
  entries: readonly JournalEntry[],
  nowMs: number,
  retentionMs: number = JOURNAL_RETENTION_MS,
  limit: number = JOURNAL_PRUNE_BATCH_LIMIT,
): string[] {
  return entries
    .filter(
      (entry) =>
        (entry.status === "SUCCEEDED" || entry.status === "FAILED") &&
        entry.resolution === null &&
        nowMs - Date.parse(entry.updated_at) >= retentionMs,
    )
    .sort(
      (a, b) =>
        Date.parse(a.updated_at) - Date.parse(b.updated_at) ||
        a.operation_id.localeCompare(b.operation_id),
    )
    .slice(0, limit)
    .map((entry) => entry.operation_id);
}
