/**
 * The `enhance_contact` change planning (FR-08; architecture, section 5.3).
 *
 * `planEnhancement` turns validated input and the target's current stored
 * contact into a deterministic change plan: the resulting contact, the
 * fields that change and the `record_version` the contact will have once
 * the plan is written. It is a pure function over the contact domain:
 * nothing here reads or writes the sheet, journals the operation or checks
 * that the preview is current.
 *
 * The write coordinator is expected to call it inside its serialized
 * critical section (ADR-004), on a contact it has just re-read, after it
 * has compared that contact's `record_version` with
 * `plan.expected_record_version`. Planning against a contact that has
 * changed since the preview is not detected here. Google Sheets has no
 * row-level compare-and-swap, so neither step excludes an external edit
 * made between the read and the write.
 */
import {
  type Contact,
  type ContactEnhancementFields,
  type ContactFields,
  contactSchema,
  type EnhanceContactInput,
  generateRecordVersion,
  utcTimestampSchema,
} from "../../domain/contacts";
import { CONTACT_FIELD_NAMES, compareField } from "./add-contact";

/** An editable contact field name. */
export type ContactFieldName = keyof ContactFields;

/** A change plan for one enhancement. It is not journaled as a whole. */
export interface EnhancementPlan {
  /** The target contact's ID, as in the input. */
  readonly contact_id: string;
  /**
   * The `record_version` the client was shown, exactly as in the input. The
   * coordinator compares it with the current contact's fingerprint and
   * rejects a stale preview; planning does not.
   */
  readonly expected_record_version: string;
  /**
   * The contact as it will be after the write: the current contact with
   * the changed fields applied and `updated_at` set to the planning time.
   * `contact_id` and `created_at` are unchanged.
   */
  readonly contact: Contact;
  /** The fields whose value changes, in worksheet order. Never empty. */
  readonly changed_fields: readonly ContactFieldName[];
  /**
   * `generateRecordVersion(contact)`: the fingerprint the target will have
   * once the plan is written, and the journal's expected post-write
   * `record_version`.
   */
  readonly post_write_record_version: string;
}

/** Why a request cannot be planned. Nothing is written. */
export type EnhancementPlanRejectionCode =
  /**
   * `fill_fields` holds a value for a field that is populated with a
   * different value. Filling never overwrites a populated field; the user
   * must select the field for replacement instead.
   */
  | "FILL_TARGET_POPULATED"
  /**
   * `replace_fields` holds a value for a field that is blank. Replacement
   * is only for populated fields; blank fields go in `fill_fields`.
   */
  | "REPLACE_TARGET_BLANK"
  /** Every requested value already equals the current value. */
  | "NO_EFFECTIVE_CHANGES";

export type EnhancementPlanResult =
  | { readonly ok: true; readonly plan: EnhancementPlan }
  | {
      readonly ok: false;
      readonly code: "FILL_TARGET_POPULATED";
      /** The populated fields `fill_fields` asked to fill, in worksheet order. */
      readonly fields: readonly ContactFieldName[];
    }
  | {
      readonly ok: false;
      readonly code: "REPLACE_TARGET_BLANK";
      /** The blank fields `replace_fields` asked to replace, in worksheet order. */
      readonly fields: readonly ContactFieldName[];
    }
  | { readonly ok: false; readonly code: "NO_EFFECTIVE_CHANGES" };

/**
 * Plan an enhancement of `current` from `input`.
 *
 * Each requested field is compared with the current value using the same
 * rule as the duplicate preview (`compareField`):
 *
 * - `fill_fields`: a blank current field takes the value; a populated field
 *   with an equal value is no change; a populated field with a different
 *   value rejects the request with `FILL_TARGET_POPULATED`.
 * - `replace_fields`: a different value replaces the populated current
 *   value; an equal value is no change; a blank current field rejects the
 *   request with `REPLACE_TARGET_BLANK`.
 *
 * A rejection applies to the whole request: nothing is planned in part. If
 * both kinds of invalid target are present, `FILL_TARGET_POPULATED` is
 * reported.
 *
 * Requested values that equal the current value are not changes and are
 * left out of `changed_fields`. A request with no change at all is rejected
 * with `NO_EFFECTIVE_CHANGES`. Fields not requested keep their value.
 *
 * @param input Validated by `enhanceContactInputSchema`.
 * @param current The stored contact whose ID is `input.contact_id`.
 * @param updatedAt The server's modification time, ISO 8601 in UTC (`Z`).
 * @throws {TypeError} if `current` is not the input's contact, or
 *   `updatedAt` is not a UTC timestamp. These are caller errors.
 */
export async function planEnhancement(
  input: EnhanceContactInput,
  current: Contact,
  updatedAt: string,
): Promise<EnhancementPlanResult> {
  if (current.contact_id !== input.contact_id) {
    throw new TypeError("The current contact is not the enhancement target");
  }
  if (!utcTimestampSchema.safeParse(updatedAt).success) {
    throw new TypeError("updatedAt must be an ISO 8601 UTC timestamp");
  }

  const fill: ContactEnhancementFields = input.fill_fields ?? {};
  const replace: ContactEnhancementFields = input.replace_fields ?? {};
  const fields: ContactFields = {
    name: current.name,
    email: current.email,
    phone: current.phone,
    company: current.company,
    notes: current.notes,
  };
  const changed: ContactFieldName[] = [];
  const populatedFillTargets: ContactFieldName[] = [];
  const blankReplaceTargets: ContactFieldName[] = [];

  for (const field of CONTACT_FIELD_NAMES) {
    const fillValue = fill[field];
    const replaceValue = replace[field];
    if (fillValue !== undefined && replaceValue !== undefined) {
      // The input schema rejects this; do not pick a precedence here.
      throw new TypeError(`${field} is in both fill_fields and replace_fields`);
    }
    const proposed = fillValue ?? replaceValue;
    if (proposed === undefined) {
      continue;
    }
    const { status } = compareField(field, current[field], proposed);
    if (status === "equal") {
      continue;
    }
    if (status === "different" && fillValue !== undefined) {
      populatedFillTargets.push(field);
      continue;
    }
    if (status === "missing" && replaceValue !== undefined) {
      blankReplaceTargets.push(field);
      continue;
    }
    fields[field] = proposed;
    changed.push(field);
  }

  if (populatedFillTargets.length > 0) {
    return {
      ok: false,
      code: "FILL_TARGET_POPULATED",
      fields: populatedFillTargets,
    };
  }
  if (blankReplaceTargets.length > 0) {
    return {
      ok: false,
      code: "REPLACE_TARGET_BLANK",
      fields: blankReplaceTargets,
    };
  }
  if (changed.length === 0) {
    return { ok: false, code: "NO_EFFECTIVE_CHANGES" };
  }

  // Requested values are validated and non-blank, so the result keeps the
  // contact invariants; checking it with the stored-contact schema guards
  // against a current contact that did not.
  const contact = contactSchema.parse({
    contact_id: current.contact_id,
    ...fields,
    created_at: current.created_at,
    updated_at: updatedAt,
  });

  return {
    ok: true,
    plan: {
      contact_id: input.contact_id,
      expected_record_version: input.expected_record_version,
      contact,
      changed_fields: changed,
      post_write_record_version: await generateRecordVersion(contact),
    },
  };
}
