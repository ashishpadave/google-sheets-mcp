/**
 * Write journal domain: the journal entry model, its schemas and the
 * status-transition rules from ADR-004.
 *
 * This is the journal's contract only. Durable storage, the write queue,
 * Google Sheets calls, reconciliation and operator resolution tooling belong
 * to the write coordinator and are not here. Like the contact domain, this
 * module must not depend on Google Sheets, MCP transport, Durable Objects or
 * persistence (enforced for `src/domain/` by Biome, see biome.json).
 */

export {
  ADD_PAYLOAD_HASH_FIELDS,
  canonicalAddPayload,
  hashAddPayload,
} from "./journal.payload-hash";
export {
  addJournalEntrySchema,
  enhanceJournalEntrySchema,
  JOURNAL_TEXT_LIMITS,
  journalEntrySchema,
  journalUuidSchema,
  operatorResolutionSchema,
  reconciliationObservationSchema,
  sha256HexSchema,
} from "./journal.schemas";
export {
  FINAL_STATUSES,
  type TransitionRejection,
  type TransitionResult,
  validateStatusTransition,
} from "./journal.transitions";
export {
  type AddJournalEntry,
  type EnhanceJournalEntry,
  JOURNAL_OPERATION_TYPES,
  JOURNAL_STATUSES,
  type JournalEntry,
  type JournalOperationType,
  type JournalStatus,
  type OperatorResolution,
  RESOLUTION_STATUSES,
  type ReconciliationObservation,
  type ResolutionStatus,
} from "./journal.types";
