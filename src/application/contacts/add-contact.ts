/**
 * The `add_contact` business rules (FR-04, FR-08; architecture, section
 * 5.2): building the canonical contact, recognising an idempotent retry,
 * and finding and previewing duplicate-email candidates.
 *
 * These are pure functions over the contact domain. The write coordinator
 * (`../writes/write-coordinator.ts`) calls them inside its serialized
 * critical section, on contacts it has just re-read, so that the checks and
 * the append form one step among this server's writes (ADR-004). Nothing
 * here reads or writes the sheet.
 */
import {
  type AddContactInput,
  type Contact,
  type ContactFields,
  deriveContactId,
  generateRecordVersion,
  normalizeEmailForComparison,
} from "../../domain/contacts";
import { canonicalAddPayload } from "../../domain/journal";

/** The editable contact fields, in worksheet order. */
export const CONTACT_FIELD_NAMES = [
  "name",
  "email",
  "phone",
  "company",
  "notes",
] as const satisfies readonly (keyof ContactFields)[];

/**
 * The canonical contact a new add appends: the contact ID derived from the
 * idempotency key (ADR-003), the normalized input fields, `created_at` set
 * by the server and `updated_at` blank (never modified).
 */
export function buildNewContact(
  input: AddContactInput,
  createdAt: string,
): Contact {
  return {
    contact_id: deriveContactId(input.idempotency_key),
    name: input.name,
    email: input.email,
    phone: input.phone,
    company: input.company,
    notes: input.notes,
    created_at: createdAt,
    updated_at: "",
  };
}

/**
 * Whether `existing`, the stored contact whose ID was derived from
 * `input.idempotency_key`, holds the same normalized payload as `input`.
 *
 * The comparison uses the journal's canonical add payload
 * (`canonicalAddPayload`, the input of the journaled payload hash), so an
 * idempotent retry is judged by the same representation as reconciliation.
 * The request cannot carry the server-managed values, so `created_at` and
 * `updated_at` are taken from `existing`; `contact_id` is equal by
 * derivation. The result is therefore true exactly when the five normalized
 * editable fields are equal. Omitted, blank and whitespace-only optional
 * values are all `""` after `addContactInputSchema`, as in stored contacts.
 */
export function isSameAddPayload(
  existing: Contact,
  input: AddContactInput,
): boolean {
  const replay: Contact = {
    ...buildNewContact(input, existing.created_at),
    updated_at: existing.updated_at,
  };
  return canonicalAddPayload(replay) === canonicalAddPayload(existing);
}

/**
 * The contacts whose email matches `email` under the duplicate rule (FR-08):
 * surrounding whitespace removed and lowercased, nothing else. A blank email
 * matches nothing; phone numbers are never compared (phone-only duplicate
 * detection is deferred). Worksheet order is kept.
 */
export function findEmailMatches(
  contacts: readonly Contact[],
  email: string,
): Contact[] {
  const wanted = normalizeEmailForComparison(email);
  if (wanted === "") {
    return [];
  }
  return contacts.filter(
    (contact) =>
      contact.email !== "" &&
      normalizeEmailForComparison(contact.email) === wanted,
  );
}

/**
 * How one proposed field compares with a candidate's stored value:
 *
 * - `missing`: the candidate's value is blank and a value is proposed;
 * - `equal`: the proposed value equals the candidate's value;
 * - `different`: both are non-blank and differ;
 * - `not_proposed`: the add proposes no value for this field.
 */
export type FieldComparisonStatus =
  "missing" | "equal" | "different" | "not_proposed";

export interface FieldComparison {
  readonly status: FieldComparisonStatus;
  /** The candidate's stored value, or `""`. */
  readonly existing: string;
  /** The proposed normalized value, or `""`. */
  readonly proposed: string;
}

/** One duplicate-email candidate and its field-level comparison preview. */
export interface DuplicateCandidate {
  /** The stored contact, unchanged. */
  readonly contact: Contact;
  /**
   * The candidate's `record_version` fingerprint, for a later
   * `enhance_contact` call's `expected_record_version` (FR-08).
   */
  readonly record_version: string;
  /** Every editable field, compared with the proposed value. */
  readonly fields: { readonly [K in keyof ContactFields]: FieldComparison };
}

/** Compares one field. Emails are compared with the duplicate rule. */
export function compareField(
  field: keyof ContactFields,
  existing: string,
  proposed: string,
): FieldComparison {
  let status: FieldComparisonStatus;
  if (proposed === "") {
    status = "not_proposed";
  } else if (existing === "") {
    status = "missing";
  } else if (
    field === "email"
      ? normalizeEmailForComparison(existing) ===
        normalizeEmailForComparison(proposed)
      : existing === proposed
  ) {
    status = "equal";
  } else {
    status = "different";
  }
  return { status, existing, proposed };
}

/** The comparison preview of `proposed` against one candidate. */
export async function buildDuplicateCandidate(
  candidate: Contact,
  proposed: ContactFields,
): Promise<DuplicateCandidate> {
  const fields = Object.fromEntries(
    CONTACT_FIELD_NAMES.map((field) => [
      field,
      compareField(field, candidate[field], proposed[field]),
    ]),
  ) as DuplicateCandidate["fields"];
  return {
    contact: candidate,
    record_version: await generateRecordVersion(candidate),
    fields,
  };
}
