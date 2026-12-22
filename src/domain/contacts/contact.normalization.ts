/**
 * Pure, deterministic and idempotent normalization of contact fields.
 *
 * Only surrounding whitespace is removed, and email is lowercased. Internal
 * whitespace, phone punctuation and the content of names and company names
 * are preserved: no reformatting, transliteration or Unicode normalization.
 * An absent or blank optional value becomes `""`.
 */

import type { ContactFields } from "./contact.types";

/** Trim surrounding whitespace. */
export function normalizeName(name: string): string {
  return name.trim();
}

/** Trim surrounding whitespace and lowercase. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** Trim surrounding whitespace. Punctuation and spacing inside are kept. */
export function normalizePhone(phone: string): string {
  return phone.trim();
}

/** Trim surrounding whitespace. */
export function normalizeCompany(company: string): string {
  return company.trim();
}

/** Trim surrounding whitespace. Line breaks inside the notes are kept. */
export function normalizeNotes(notes: string): string {
  return notes.trim();
}

/**
 * Email form used to compare addresses when looking for duplicates (FR-08):
 * surrounding whitespace removed and lowercased. Dots and plus-addressing
 * suffixes are kept, and no provider-specific rules are applied, so
 * `a.b+x@example.com` and `ab@example.com` are different addresses.
 */
export function normalizeEmailForComparison(email: string): string {
  return email.trim().toLowerCase();
}

/** Input to {@link normalizeContactFields}: optional fields may be absent. */
export interface ContactFieldsInput {
  name: string;
  email?: string | undefined;
  phone?: string | undefined;
  company?: string | undefined;
  notes?: string | undefined;
}

/**
 * Normalize the editable contact fields. Absent optional fields become `""`.
 * Applying it to its own output returns an equal value.
 */
export function normalizeContactFields(
  fields: ContactFieldsInput,
): ContactFields {
  return {
    name: normalizeName(fields.name),
    email: normalizeEmail(fields.email ?? ""),
    phone: normalizePhone(fields.phone ?? ""),
    company: normalizeCompany(fields.company ?? ""),
    notes: normalizeNotes(fields.notes ?? ""),
  };
}
