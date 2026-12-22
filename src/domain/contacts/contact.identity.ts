/**
 * Deterministic contact IDs (ADR-003, FR-04).
 *
 * A contact's ID is the UUID v5 (RFC 9562, section 5.5) of its add
 * operation's idempotency key, in the fixed application namespace below. A
 * retried add with the same key therefore derives the same ID, which lets the
 * server find a contact that an earlier attempt already appended.
 */

import { v5 as uuidv5 } from "uuid";
import { idempotencyKeySchema } from "./contact.schemas";

/**
 * The application's UUID v5 namespace for contact IDs.
 *
 * Generated once, at random, for this application. It MUST NOT change: every
 * stored contact ID was derived with it, and changing it would make retried
 * adds derive different IDs and so append duplicate contacts.
 */
export const CONTACT_ID_NAMESPACE = "9b2ded98-2489-4f9a-93de-83818c7a0a9f";

/**
 * Derive the contact ID for an idempotency key.
 *
 * The key is validated as a UUID and put in lowercase canonical form; the
 * UTF-8 bytes of that form are the UUID v5 name. The same key, in any letter
 * case, always gives the same lowercase contact ID.
 *
 * @throws {TypeError} if `idempotencyKey` is not a UUID.
 */
export function deriveContactId(idempotencyKey: string): string {
  const parsed = idempotencyKeySchema.safeParse(idempotencyKey);
  if (!parsed.success) {
    throw new TypeError("Idempotency key must be a UUID");
  }
  return uuidv5(parsed.data, CONTACT_ID_NAMESPACE);
}
