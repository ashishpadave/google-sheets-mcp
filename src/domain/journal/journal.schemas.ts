/**
 * Zod schemas for write journal entries (ADR-004).
 *
 * They validate stored journal records and do not normalize: every value
 * must already be in canonical form (lowercase UUIDs, lowercase hex digests,
 * UTC timestamps, trimmed text). Unknown keys are rejected, so an entry
 * cannot carry contact field values or other data outside the model.
 */

import { z } from "zod";
import {
  characterLength,
  contactIdSchema,
  hasProhibitedControlCharacters,
  hasProhibitedNotesControlCharacters,
  utcTimestampSchema,
} from "../contacts";
import {
  JOURNAL_STATUSES,
  type JournalEntry,
  type OperatorResolution,
  RESOLUTION_STATUSES,
  type ReconciliationObservation,
} from "./journal.types";

/**
 * Length limits for journal text, in Unicode characters. They bound stored
 * operator-facing text; they are not user input limits.
 */
export const JOURNAL_TEXT_LIMITS = {
  operator_id: 200,
  decision: 200,
  reason: 2000,
  summary: 500,
} as const;

/** A lowercase canonical UUID, as used for operation IDs and idempotency keys. */
export const journalUuidSchema = z
  .uuid("Must be a UUID")
  .refine((value) => value === value.toLowerCase(), "UUID must be lowercase");

/**
 * A SHA-256 digest in the project's documented representation: 64 lowercase
 * hexadecimal digits, as produced by `generateRecordVersion`.
 */
export const sha256HexSchema = z
  .string()
  .regex(
    /^[0-9a-f]{64}$/,
    "Must be a SHA-256 digest of 64 lowercase hexadecimal digits",
  );

/**
 * Stored text: trimmed, non-blank, at most `max` characters and free of
 * control characters (tab, line feed and carriage return are allowed when
 * `multiline`).
 */
function journalTextSchema(
  label: string,
  max: number,
  options: { multiline: boolean } = { multiline: false },
) {
  const prohibited = options.multiline
    ? hasProhibitedNotesControlCharacters
    : hasProhibitedControlCharacters;
  return z
    .string()
    .refine((value) => value === value.trim(), `${label} must be trimmed`)
    .refine((value) => value !== "", `${label} must not be blank`)
    .refine(
      (value) => characterLength(value) <= max,
      `${label} must be at most ${max} characters`,
    )
    .refine(
      (value) => !prohibited(value),
      `${label} must not contain control characters`,
    );
}

/** True if timestamp `later` is not before `earlier` (both valid ISO 8601). */
function notBefore(later: string, earlier: string): boolean {
  return Date.parse(later) >= Date.parse(earlier);
}

/** A reconciliation observation. It never resolves an entry. */
export const reconciliationObservationSchema = z
  .strictObject({
    observed_at: utcTimestampSchema,
    contact_found: z.boolean(),
    observed_record_version: sha256HexSchema.nullable(),
    summary: journalTextSchema("Summary", JOURNAL_TEXT_LIMITS.summary),
  })
  .refine(
    (observation) =>
      observation.contact_found ===
      (observation.observed_record_version !== null),
    {
      message:
        "Observed record version must be present exactly when the contact was found",
      path: ["observed_record_version"],
    },
  ) satisfies z.ZodType<ReconciliationObservation>;

/**
 * A complete operator resolution record (ADR-004). Every field is required,
 * and responsibility must be accepted explicitly with `true`.
 */
export const operatorResolutionSchema = z.strictObject({
  operator_id: journalTextSchema(
    "Operator ID",
    JOURNAL_TEXT_LIMITS.operator_id,
  ),
  resolved_at: utcTimestampSchema,
  previous_status: z.literal("UNRESOLVED", {
    error: "Previous status must be UNRESOLVED",
  }),
  new_status: z.enum(RESOLUTION_STATUSES, {
    error: "New status must be SUCCEEDED or FAILED",
  }),
  decision: journalTextSchema("Decision", JOURNAL_TEXT_LIMITS.decision),
  reason: journalTextSchema("Reason", JOURNAL_TEXT_LIMITS.reason, {
    multiline: true,
  }),
  responsibility_accepted: z.literal(true, {
    error: "Responsibility must be explicitly accepted",
  }),
}) satisfies z.ZodType<OperatorResolution>;

const journalEntryBaseShape = {
  operation_id: journalUuidSchema,
  status: z.enum(JOURNAL_STATUSES),
  contact_id: contactIdSchema,
  payload_hash: sha256HexSchema,
  created_at: utcTimestampSchema,
  updated_at: utcTimestampSchema,
  attempt_count: z
    .number()
    .int("Attempt count must be an integer")
    .nonnegative("Attempt count must not be negative"),
  observations: z.array(reconciliationObservationSchema),
  resolution: operatorResolutionSchema.nullable(),
};

/** Journal entry for `add_contact`: requires the idempotency key. */
export const addJournalEntrySchema = z.strictObject({
  ...journalEntryBaseShape,
  operation_type: z.literal("add"),
  idempotency_key: journalUuidSchema,
});

/** Journal entry for `enhance_contact`: requires the expected fingerprint. */
export const enhanceJournalEntrySchema = z.strictObject({
  ...journalEntryBaseShape,
  operation_type: z.literal("enhance"),
  expected_record_version: sha256HexSchema,
});

/**
 * A journal entry of either operation type, with the cross-field rules:
 *
 * - `updated_at`, every `observed_at` and `resolved_at` are not before
 *   `created_at`.
 * - A resolution is present only on a `SUCCEEDED` or `FAILED` entry, and its
 *   `new_status` equals the entry's status. A `PENDING` or `UNRESOLVED` entry
 *   has no resolution. A `SUCCEEDED` or `FAILED` entry reached automatically
 *   has none either.
 */
export const journalEntrySchema = z
  .discriminatedUnion("operation_type", [
    addJournalEntrySchema,
    enhanceJournalEntrySchema,
  ])
  .superRefine((entry, ctx) => {
    if (!notBefore(entry.updated_at, entry.created_at)) {
      ctx.addIssue({
        code: "custom",
        message: "Updated time must not be before created time",
        path: ["updated_at"],
      });
    }
    entry.observations.forEach((observation, index) => {
      if (!notBefore(observation.observed_at, entry.created_at)) {
        ctx.addIssue({
          code: "custom",
          message: "Observation time must not be before created time",
          path: ["observations", index, "observed_at"],
        });
      }
    });
    const { resolution } = entry;
    if (resolution === null) {
      return;
    }
    if (entry.status !== "SUCCEEDED" && entry.status !== "FAILED") {
      ctx.addIssue({
        code: "custom",
        message: `A ${entry.status} entry must not have a resolution`,
        path: ["resolution"],
      });
    } else if (resolution.new_status !== entry.status) {
      ctx.addIssue({
        code: "custom",
        message: "Resolution status must equal the entry status",
        path: ["resolution", "new_status"],
      });
    }
    if (!notBefore(resolution.resolved_at, entry.created_at)) {
      ctx.addIssue({
        code: "custom",
        message: "Resolution time must not be before created time",
        path: ["resolution", "resolved_at"],
      });
    }
  }) satisfies z.ZodType<JournalEntry>;
