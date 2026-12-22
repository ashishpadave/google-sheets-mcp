/**
 * Journal retention (ADR-004, "Persistent minimal journal").
 *
 * Only `SUCCEEDED` and `FAILED` entries that the coordinator reached
 * automatically (no operator resolution) are pruned, once they have been
 * unchanged for the retention period. `PENDING` and `UNRESOLVED` entries are
 * never pruned, expired or discarded, however old. An operator-resolved
 * entry keeps its resolution record and is not pruned by this routine
 * either; its retention is decided with the Milestone 2 administrative
 * mechanism.
 *
 * Pruning removes diagnostics only. Add idempotency does not depend on the
 * journal: the deterministic `contact_id` in the sheet is the durable
 * evidence of a completed add (ADR-003).
 */
import type { JournalEntry } from "../../domain/journal";

/** Selected retention period: 30 days after an entry last changed. */
export const JOURNAL_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Operation IDs of the entries eligible for pruning at `nowMs`: automatic
 * `SUCCEEDED` or `FAILED` entries whose `updated_at` is at least
 * `retentionMs` in the past.
 */
export function selectPrunableEntries(
  entries: readonly JournalEntry[],
  nowMs: number,
  retentionMs: number = JOURNAL_RETENTION_MS,
): string[] {
  return entries
    .filter(
      (entry) =>
        (entry.status === "SUCCEEDED" || entry.status === "FAILED") &&
        entry.resolution === null &&
        nowMs - Date.parse(entry.updated_at) >= retentionMs,
    )
    .map((entry) => entry.operation_id);
}
