/**
 * Contact domain: the canonical contact model, its validation and
 * normalization, deterministic contact IDs and the record-version
 * fingerprint.
 *
 * This module must not depend on Google Sheets, MCP transport, Durable
 * Objects or persistence. Biome's `noRestrictedImports` rule enforces this
 * for `src/domain/` (see biome.json).
 */

export {
  CONTACT_ID_NAMESPACE,
  deriveContactId,
} from "./contact.identity";
export {
  canonicalRecordVersionInput,
  generateRecordVersion,
  RECORD_VERSION_FIELDS,
} from "./contact.fingerprint";
export {
  type ContactFieldsInput,
  normalizeCompany,
  normalizeContactFields,
  normalizeEmail,
  normalizeEmailForComparison,
  normalizeName,
  normalizeNotes,
  normalizePhone,
} from "./contact.normalization";
export {
  addContactInputSchema,
  contactEnhancementFieldsSchema,
  contactIdSchema,
  contactSchema,
  enhanceContactInputSchema,
  idempotencyKeySchema,
  recordVersionSchema,
  utcTimestampSchema,
} from "./contact.schemas";
export {
  type AddContactInput,
  type Contact,
  type ContactEnhancementFields,
  type ContactFields,
  type EnhanceContactInput,
  SERVER_MANAGED_FIELDS,
} from "./contact.types";
export {
  CONTACT_FIELD_LIMITS,
  characterLength,
  hasEmailOrPhone,
  hasProhibitedControlCharacters,
  hasProhibitedNotesControlCharacters,
} from "./contact.validation";
