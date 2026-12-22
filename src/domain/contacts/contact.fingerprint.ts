/**
 * The `record_version` fingerprint (operational limits, section 5).
 *
 * An opaque SHA-256 digest of a contact's ID, editable fields and
 * `updated_at`. The enhancement operation compares it with the value returned
 * in a preview to detect a contact that changed in between, including a
 * manual spreadsheet edit that left `updated_at` unchanged. It is a
 * stale-preview detection token, not an authorization credential.
 */

import type { Contact } from "./contact.types";

/**
 * The fields in the fingerprint, in canonical order. `created_at`, the row
 * number, formatting and other repository metadata are not included.
 */
export const RECORD_VERSION_FIELDS = [
  "contact_id",
  "name",
  "email",
  "phone",
  "company",
  "notes",
  "updated_at",
] as const;

/**
 * Canonical serialization of the fingerprint fields: `JSON.stringify` of an
 * object holding exactly {@link RECORD_VERSION_FIELDS}, in that order.
 * Properties of `contact` outside that list are ignored.
 */
export function canonicalRecordVersionInput(contact: Contact): string {
  return JSON.stringify({
    contact_id: contact.contact_id,
    name: contact.name,
    email: contact.email,
    phone: contact.phone,
    company: contact.company,
    notes: contact.notes,
    updated_at: contact.updated_at,
  });
}

/**
 * The contact's `record_version`: SHA-256 of the UTF-8 encoding of
 * {@link canonicalRecordVersionInput}, as 64 lowercase hexadecimal digits.
 */
export async function generateRecordVersion(contact: Contact): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalRecordVersionInput(contact));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}
