/**
 * Journal status-transition rules (ADR-004, "Status transitions").
 *
 * | From         | To                      | Condition                          |
 * |--------------|-------------------------|------------------------------------|
 * | (new)        | `PENDING`               | -                                  |
 * | `PENDING`    | `SUCCEEDED`, `FAILED`, `UNRESOLVED` | coordinator; no resolution |
 * | `UNRESOLVED` | `SUCCEEDED`, `FAILED`   | operator; complete resolution record |
 *
 * No other transition is permitted. `SUCCEEDED` and `FAILED` are final, and
 * no status transitions to itself. The validator is pure: it persists
 * nothing and has no side effects.
 */

import { operatorResolutionSchema } from "./journal.schemas";
import type { JournalStatus } from "./journal.types";

/** Why a transition was refused. */
export type TransitionRejection =
  /** The transition is not in the permitted table. */
  | "TRANSITION_NOT_PERMITTED"
  /** The entry is `SUCCEEDED` or `FAILED`, which are final. */
  | "FINAL_STATUS"
  /** Leaving `UNRESOLVED` needs an operator resolution record. */
  | "RESOLUTION_REQUIRED"
  /** The resolution record is incomplete or malformed. */
  | "RESOLUTION_INVALID"
  /** The resolution record's `new_status` is not the target status. */
  | "RESOLUTION_STATUS_MISMATCH"
  /** A resolution was supplied for a transition the coordinator makes. */
  | "RESOLUTION_NOT_PERMITTED";

/** Outcome of {@link validateStatusTransition}. */
export type TransitionResult =
  { ok: true } | { ok: false; reason: TransitionRejection };

/** Final statuses: no transition leaves them. */
export const FINAL_STATUSES: readonly JournalStatus[] = ["SUCCEEDED", "FAILED"];

/** Transitions the coordinator makes from `PENDING`, without a resolution. */
const FROM_PENDING: readonly JournalStatus[] = [
  "SUCCEEDED",
  "FAILED",
  "UNRESOLVED",
];

/** Transitions an operator makes from `UNRESOLVED`, with a resolution. */
const FROM_UNRESOLVED: readonly JournalStatus[] = ["SUCCEEDED", "FAILED"];

const ok: TransitionResult = { ok: true };

function reject(reason: TransitionRejection): TransitionResult {
  return { ok: false, reason };
}

/**
 * Check whether a journal entry may move from `from` to `to`.
 *
 * @param from The current status, or `null` for a new entry.
 * @param to The proposed status.
 * @param resolution The operator resolution record. Required, and validated,
 *   only to leave `UNRESOLVED`; it must be omitted (or `undefined`) for every
 *   other transition, because a coordinator transition is never a
 *   resolution. A reconciliation observation is not a resolution.
 */
export function validateStatusTransition(
  from: JournalStatus | null,
  to: JournalStatus,
  resolution?: unknown,
): TransitionResult {
  if (from === null) {
    if (to !== "PENDING") {
      return reject("TRANSITION_NOT_PERMITTED");
    }
    return resolution === undefined ? ok : reject("RESOLUTION_NOT_PERMITTED");
  }
  if (FINAL_STATUSES.includes(from)) {
    return reject("FINAL_STATUS");
  }
  if (from === "PENDING") {
    if (!FROM_PENDING.includes(to)) {
      return reject("TRANSITION_NOT_PERMITTED");
    }
    return resolution === undefined ? ok : reject("RESOLUTION_NOT_PERMITTED");
  }
  if (from === "UNRESOLVED") {
    if (!FROM_UNRESOLVED.includes(to)) {
      return reject("TRANSITION_NOT_PERMITTED");
    }
    if (resolution === undefined || resolution === null) {
      return reject("RESOLUTION_REQUIRED");
    }
    const parsed = operatorResolutionSchema.safeParse(resolution);
    if (!parsed.success) {
      return reject("RESOLUTION_INVALID");
    }
    return parsed.data.new_status === to
      ? ok
      : reject("RESOLUTION_STATUS_MISMATCH");
  }
  return reject("TRANSITION_NOT_PERMITTED");
}
