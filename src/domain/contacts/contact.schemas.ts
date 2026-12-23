/**
 * Zod schemas for contacts and contact operation input.
 *
 * Operation input schemas (`addContactInputSchema`,
 * `contactEnhancementFieldsSchema`, `enhanceContactInputSchema`) normalize first and then validate, so
 * limits apply to the trimmed value. They reject unknown keys, which include
 * the server-managed `contact_id`, `created_at`, `updated_at` and the derived
 * `record_version`.
 *
 * `contactSchema` validates a stored contact. It does not normalize: every
 * field must already be in normalized form.
 */

import { z } from "zod";
import {
  normalizeCompany,
  normalizeEmail,
  normalizeName,
  normalizeNotes,
  normalizePhone,
} from "./contact.normalization";
import type {
  AddContactInput,
  Contact,
  ContactEnhancementFields,
  ContactFields,
  EnhanceContactInput,
} from "./contact.types";
import {
  CONTACT_FIELD_LIMITS,
  characterLength,
  hasEmailOrPhone,
  hasProhibitedControlCharacters,
  hasProhibitedNotesControlCharacters,
} from "./contact.validation";

type FieldName = keyof ContactFields;

interface FieldRule {
  label: string;
  normalize: (value: string) => string;
  hasProhibitedControlCharacters: (value: string) => boolean;
  isValidFormat?: (value: string) => boolean;
  formatMessage?: string;
}

const FIELD_RULES: Record<FieldName, FieldRule> = {
  name: {
    label: "Name",
    normalize: normalizeName,
    hasProhibitedControlCharacters,
  },
  email: {
    label: "Email",
    normalize: normalizeEmail,
    hasProhibitedControlCharacters,
    isValidFormat: (value) => z.regexes.email.test(value),
    formatMessage: "Email must be a valid email address",
  },
  phone: {
    label: "Phone",
    normalize: normalizePhone,
    hasProhibitedControlCharacters,
  },
  company: {
    label: "Company",
    normalize: normalizeCompany,
    hasProhibitedControlCharacters,
  },
  notes: {
    label: "Notes",
    normalize: normalizeNotes,
    hasProhibitedControlCharacters: hasProhibitedNotesControlCharacters,
  },
};

/**
 * Schema for one contact field.
 *
 * - `normalize`: normalize the value, then validate it (operation input).
 *   Otherwise the value must already be normalized (stored contacts).
 * - `allowBlank`: whether `""` is accepted. Blank means "absent" for an
 *   optional field. A non-blank value must meet the field's limits.
 */
function fieldSchema(
  field: FieldName,
  options: { normalize: boolean; allowBlank: boolean },
) {
  const rule = FIELD_RULES[field];
  const { max } = CONTACT_FIELD_LIMITS[field];
  const base = options.normalize
    ? z.string().overwrite(rule.normalize)
    : z
        .string()
        .refine(
          (value) => value === rule.normalize(value),
          `${rule.label} must be normalized`,
        );
  return base
    .refine(
      (value) => !rule.hasProhibitedControlCharacters(value),
      `${rule.label} must not contain control characters`,
    )
    .refine(
      (value) => options.allowBlank || value !== "",
      `${rule.label} must not be blank`,
    )
    .refine(
      (value) => characterLength(value) <= max,
      `${rule.label} must be at most ${max} characters`,
    )
    .refine(
      (value) => value === "" || (rule.isValidFormat?.(value) ?? true),
      rule.formatMessage ?? `${rule.label} is not valid`,
    );
}

const EMAIL_OR_PHONE_MESSAGE = "Email or phone is required";

/**
 * A client-generated UUID idempotency key. Surrounding whitespace is removed
 * and the key is lowercased, so the same UUID in any letter case is the same
 * key.
 */
export const idempotencyKeySchema = z
  .string()
  .overwrite((value) => value.trim().toLowerCase())
  .pipe(z.uuid("Idempotency key must be a UUID"));

/** A stored contact ID: a UUID in lowercase canonical form. */
export const contactIdSchema = z
  .uuid("Contact ID must be a UUID")
  .refine(
    (value) => value === value.toLowerCase(),
    "Contact ID must be lowercase",
  );

/** A server-generated timestamp: ISO 8601 in UTC, with the `Z` designator. */
export const utcTimestampSchema = z.iso.datetime(
  "Timestamp must be an ISO 8601 UTC date-time ending in Z",
);

/** A canonical, stored contact. Every field must already be normalized. */
export const contactSchema = z
  .strictObject({
    contact_id: contactIdSchema,
    name: fieldSchema("name", { normalize: false, allowBlank: false }),
    email: fieldSchema("email", { normalize: false, allowBlank: true }),
    phone: fieldSchema("phone", { normalize: false, allowBlank: true }),
    company: fieldSchema("company", { normalize: false, allowBlank: true }),
    notes: fieldSchema("notes", { normalize: false, allowBlank: true }),
    created_at: utcTimestampSchema,
    updated_at: z.union([z.literal(""), utcTimestampSchema]),
  })
  .refine(hasEmailOrPhone, {
    message: EMAIL_OR_PHONE_MESSAGE,
    path: ["email"],
  }) satisfies z.ZodType<Contact>;

/**
 * `add_contact` input. Returns normalized values; absent or blank optional
 * fields become `""`. Name is required, and email or phone is required.
 */
export const addContactInputSchema = z
  .strictObject({
    idempotency_key: idempotencyKeySchema,
    name: fieldSchema("name", { normalize: true, allowBlank: false }),
    email: fieldSchema("email", { normalize: true, allowBlank: true }).default(
      "",
    ),
    phone: fieldSchema("phone", { normalize: true, allowBlank: true }).default(
      "",
    ),
    company: fieldSchema("company", {
      normalize: true,
      allowBlank: true,
    }).default(""),
    notes: fieldSchema("notes", { normalize: true, allowBlank: true }).default(
      "",
    ),
  })
  .refine(hasEmailOrPhone, {
    message: EMAIL_OR_PHONE_MESSAGE,
    path: ["email"],
  }) satisfies z.ZodType<AddContactInput>;

/**
 * Field values proposed for an existing contact, reusable by the
 * enhancement operation (for example for values that fill blank fields and
 * values that replace populated ones). Only `name`, `email`, `phone`,
 * `company` and `notes` are accepted; at least one must be present, and each
 * present value must be non-blank after normalization. Clearing a field is
 * not an enhancement.
 */
export const contactEnhancementFieldsSchema = z
  .strictObject({
    name: fieldSchema("name", {
      normalize: true,
      allowBlank: false,
    }).optional(),
    email: fieldSchema("email", {
      normalize: true,
      allowBlank: false,
    }).optional(),
    phone: fieldSchema("phone", {
      normalize: true,
      allowBlank: false,
    }).optional(),
    company: fieldSchema("company", {
      normalize: true,
      allowBlank: false,
    }).optional(),
    notes: fieldSchema("notes", {
      normalize: true,
      allowBlank: false,
    }).optional(),
  })
  .refine(
    (fields) => Object.values(fields).some((value) => value !== undefined),
    "At least one contact field is required",
  ) satisfies z.ZodType<ContactEnhancementFields>;

/**
 * A `record_version` fingerprint as `generateRecordVersion` produces it: 64
 * lowercase hexadecimal digits. The value is not trimmed or lowercased, so a
 * parsed value is exactly the value supplied.
 */
export const recordVersionSchema = z
  .string()
  .regex(
    /^[0-9a-f]{64}$/,
    "Record version must be a SHA-256 digest of 64 lowercase hexadecimal digits",
  );

const FILL_OR_REPLACE_MESSAGE = "fill_fields or replace_fields is required";

/**
 * `enhance_contact` input (FR-08; architecture, section 5.3).
 *
 * - `confirm` must be `true`; `false` or an omitted value is rejected.
 * - `contact_id` and `expected_record_version` must already be in canonical
 *   form and are returned unchanged.
 * - `fill_fields` and `replace_fields` use `contactEnhancementFieldsSchema`:
 *   only the editable fields, normalized, non-blank and within limits.
 *   Server-managed fields are unknown keys there and are rejected.
 * - At least one of the two is required, and a field must not be in both:
 *   the request is rejected rather than one collection taking precedence.
 *
 * Unknown top-level keys are rejected.
 */
export const enhanceContactInputSchema = z
  .strictObject({
    contact_id: contactIdSchema,
    expected_record_version: recordVersionSchema,
    fill_fields: contactEnhancementFieldsSchema.optional(),
    replace_fields: contactEnhancementFieldsSchema.optional(),
    confirm: z.literal(true, "Confirmation must be true"),
  })
  .refine(
    (input) =>
      input.fill_fields !== undefined || input.replace_fields !== undefined,
    { message: FILL_OR_REPLACE_MESSAGE, path: ["fill_fields"] },
  )
  .superRefine((input, ctx) => {
    const fill = input.fill_fields ?? {};
    const replace = input.replace_fields ?? {};
    for (const field of Object.keys(FIELD_RULES) as FieldName[]) {
      if (fill[field] !== undefined && replace[field] !== undefined) {
        ctx.addIssue({
          code: "custom",
          message: `${FIELD_RULES[field].label} must not be in both fill_fields and replace_fields`,
          path: ["replace_fields", field],
        });
      }
    }
  }) satisfies z.ZodType<EnhanceContactInput>;
