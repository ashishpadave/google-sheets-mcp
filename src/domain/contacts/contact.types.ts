/**
 * The canonical contact model.
 *
 * Every field is a string. An absent optional value is stored as `""`
 * (blank), the same way it appears in the worksheet. `record_version` is not
 * a contact property: it is derived from a contact by `generateRecordVersion`.
 */

/** The user-editable contact fields, normalized. */
export interface ContactFields {
  /** Required; 1–200 characters. */
  name: string;
  /** Lowercase email address, or `""`. Email or phone is required. */
  email: string;
  /** Phone number as entered (trimmed), or `""`. Email or phone is required. */
  phone: string;
  /** Organisation, or `""`. */
  company: string;
  /** Additional information, or `""`. */
  notes: string;
}

/** A stored contact: the editable fields plus server-managed values. */
export interface Contact extends ContactFields {
  /** Lowercase UUID, derived from the add operation's idempotency key. Server-managed. */
  contact_id: string;
  /** Creation time, ISO 8601 in UTC (`Z`). Server-managed. */
  created_at: string;
  /** Last modification time, ISO 8601 in UTC (`Z`), or `""` if never modified. Server-managed. */
  updated_at: string;
}

/** Validated and normalized `add_contact` input. */
export interface AddContactInput extends ContactFields {
  /** Lowercase UUID chosen by the client for this logical add operation. */
  idempotency_key: string;
}

/**
 * Validated and normalized field values proposed for an existing contact.
 * Only the fields present are proposed; each present value is non-blank.
 * An `undefined` value means the field is not proposed.
 */
export type ContactEnhancementFields = {
  [K in keyof ContactFields]?: string | undefined;
};

/**
 * Validated `enhance_contact` input (FR-08). `fill_fields` and
 * `replace_fields` each hold at least one field when present, at least one
 * of them is present, and no field is in both. `contact_id` and
 * `expected_record_version` are exactly as supplied: they are not
 * transformed, so the coordinator compares the value the client was shown.
 */
export interface EnhanceContactInput {
  /** Lowercase UUID of the contact to enhance. */
  contact_id: string;
  /** The `record_version` returned in the preview, 64 lowercase hex digits. */
  expected_record_version: string;
  /** Values to write only where the current field is blank. */
  fill_fields?: ContactEnhancementFields | undefined;
  /** Values explicitly selected to replace populated current values. */
  replace_fields?: ContactEnhancementFields | undefined;
  /** The client's explicit confirmation. Always `true`. */
  confirm: true;
}

/** Server-managed or derived fields that operation input must not contain. */
export const SERVER_MANAGED_FIELDS = [
  "contact_id",
  "created_at",
  "updated_at",
  "record_version",
] as const;
