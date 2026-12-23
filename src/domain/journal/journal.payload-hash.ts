/**
 * The journaled payload hash (ADR-004, "Persistent minimal journal").
 *
 * For `add_contact` the hashed payload is the complete canonical contact the
 * coordinator appends: its derived `contact_id`, the normalized field values
 * and the server-set timestamps. Hashing the whole row makes reconciliation
 * strict: a row with the expected `contact_id` is evidence of success only
 * if every value it holds is the value this operation wrote.
 *
 * For `enhance_contact` the same functions hash the complete contact as the
 * coordinator writes it, with its new `updated_at` (owner decision D1 on
 * issue #43). There the hash is an audit value only: an enhancement is
 * reconciled by its expected post-write `record_version`. The names keep
 * "add" because the format was defined for adds.
 *
 * The digest lets the journal refer to the payload without storing contact
 * field values. It is an unkeyed SHA-256, as ADR-004 specifies, so it is
 * not a secrecy mechanism: someone who holds the journal and guesses every
 * field value exactly could confirm the guess.
 */

import type { Contact } from "../contacts";

/**
 * The hashed fields, in canonical order: exactly the worksheet columns.
 * Changing this list or its order changes every hash, so entries written
 * earlier could no longer be reconciled. Treat it as a stored format.
 */
export const ADD_PAYLOAD_HASH_FIELDS = [
  "contact_id",
  "name",
  "email",
  "phone",
  "company",
  "notes",
  "created_at",
  "updated_at",
] as const;

/**
 * Canonical serialization: `JSON.stringify` of an object holding exactly
 * {@link ADD_PAYLOAD_HASH_FIELDS}, in that order. Other properties of
 * `contact` are ignored.
 */
export function canonicalAddPayload(contact: Contact): string {
  return JSON.stringify({
    contact_id: contact.contact_id,
    name: contact.name,
    email: contact.email,
    phone: contact.phone,
    company: contact.company,
    notes: contact.notes,
    created_at: contact.created_at,
    updated_at: contact.updated_at,
  });
}

/**
 * SHA-256 of the UTF-8 encoding of {@link canonicalAddPayload}, as 64
 * lowercase hexadecimal digits.
 */
export async function hashAddPayload(contact: Contact): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalAddPayload(contact));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}
