/**
 * The write journal model (ADR-004).
 *
 * One entry per write operation records the operation's intent and outcome.
 * It holds identifiers, hashes, timestamps and operator-facing text only:
 * never contact field values, credentials or access tokens.
 *
 * These are application-owned types. They carry no Durable Object storage
 * or Google Sheets API types: persistence and execution belong to the write
 * coordinator, which uses this model.
 */

/** The write operations that are journaled. */
export const JOURNAL_OPERATION_TYPES = ["add", "enhance"] as const;

/** A journaled write operation: `add_contact` or `enhance_contact`. */
export type JournalOperationType = (typeof JOURNAL_OPERATION_TYPES)[number];

/** Journal statuses (ADR-004). */
export const JOURNAL_STATUSES = [
  "PENDING",
  "SUCCEEDED",
  "FAILED",
  "UNRESOLVED",
] as const;

/** The status of a journal entry. */
export type JournalStatus = (typeof JOURNAL_STATUSES)[number];

/** Statuses an operator resolution may set. */
export const RESOLUTION_STATUSES = ["SUCCEEDED", "FAILED"] as const;

/** The final status chosen by an operator resolution. */
export type ResolutionStatus = (typeof RESOLUTION_STATUSES)[number];

/**
 * What the coordinator saw when it re-read the sheet for an entry, kept as a
 * diagnostic for the operator. An observation is not a resolution: it never
 * changes the entry's status, even when it looks like evidence of success or
 * failure.
 */
export interface ReconciliationObservation {
  /** When the sheet was read, ISO 8601 in UTC (`Z`). */
  observed_at: string;
  /** Whether a contact with the entry's `contact_id` was found. */
  contact_found: boolean;
  /**
   * The `record_version` of the contact found (64 lowercase hex digits), or
   * `null` when no contact was found.
   */
  observed_record_version: string | null;
  /** Short description of what was observed. Contains no contact values. */
  summary: string;
}

/**
 * The audited record of an operator moving an entry out of `UNRESOLVED`
 * (ADR-004, "Resolution record"). Every field is required, and it is not
 * altered once written. It contains no contact field values.
 */
export interface OperatorResolution {
  /** Who resolved the entry. The shared MCP bearer token is not an identity. */
  operator_id: string;
  /** When the entry was resolved, ISO 8601 in UTC (`Z`). */
  resolved_at: string;
  /** Always `UNRESOLVED`. */
  previous_status: "UNRESOLVED";
  /** The final status: `SUCCEEDED` (applied) or `FAILED` (not applied). */
  new_status: ResolutionStatus;
  /** The operator's determination, for example "applied" or "not applied". */
  decision: string;
  /** What the operator inspected and relied on, including any sheet correction. */
  reason: string;
  /** Affirmative acceptance of responsibility. Never implied or defaulted. */
  responsibility_accepted: true;
}

/** Fields common to every journal entry. */
interface JournalEntryBase {
  /** Lowercase UUID identifying the write operation. */
  operation_id: string;
  status: JournalStatus;
  /** Lowercase UUID of the contact the operation adds or enhances. */
  contact_id: string;
  /**
   * SHA-256 of the complete contact the operation writes, 64 lowercase hex
   * digits (`hashAddPayload`).
   */
  payload_hash: string;
  /** When the entry was created, ISO 8601 in UTC (`Z`). */
  created_at: string;
  /** When the entry last changed, ISO 8601 in UTC (`Z`); not before `created_at`. */
  updated_at: string;
  /** Number of times the write request was sent. A non-negative integer. */
  attempt_count: number;
  /** Reconciliation observations, oldest first. */
  observations: ReconciliationObservation[];
  /**
   * The operator resolution, present only on an entry an operator moved out
   * of `UNRESOLVED`; otherwise `null`.
   */
  resolution: OperatorResolution | null;
}

/** Journal entry for `add_contact`. */
export interface AddJournalEntry extends JournalEntryBase {
  operation_type: "add";
  /** The client's idempotency key, a lowercase UUID. */
  idempotency_key: string;
}

/** Journal entry for `enhance_contact`. */
export interface EnhanceJournalEntry extends JournalEntryBase {
  operation_type: "enhance";
  /** The expected post-write `record_version`, 64 lowercase hex digits. */
  expected_record_version: string;
}

/** A write journal entry. */
export type JournalEntry = AddJournalEntry | EnhanceJournalEntry;
