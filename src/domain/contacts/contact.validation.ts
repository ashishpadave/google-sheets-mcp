/**
 * Validation rules shared by the contact schemas.
 *
 * The limits are the approved MVP input limits in
 * docs/requirements/operational-limits.md, section 1. They are recorded here
 * only so the code can enforce them; change them there first.
 */

/**
 * Field length limits, in Unicode characters (code points), measured after
 * normalization. `min: 0` means the field may be blank.
 */
export const CONTACT_FIELD_LIMITS = {
  name: { min: 1, max: 200 },
  email: { min: 1, max: 254 },
  phone: { min: 1, max: 50 },
  company: { min: 0, max: 200 },
  notes: { min: 0, max: 2000 },
} as const;

/**
 * Number of Unicode code points in `value`. A character outside the Basic
 * Multilingual Plane, such as an emoji, counts once rather than as two
 * UTF-16 code units.
 */
export function characterLength(value: string): number {
  let length = 0;
  for (const _ of value) {
    length++;
  }
  return length;
}

// C0 controls, DEL and C1 controls (Unicode general category Cc).
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching them is the point
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/;

// As above, but tab, line feed and carriage return are allowed: line breaks
// are meaningful in free-text notes.
const NOTES_CONTROL_CHARACTERS =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: matching them is the point
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

/** True if `value` contains a control character not allowed in a single-line field. */
export function hasProhibitedControlCharacters(value: string): boolean {
  return CONTROL_CHARACTERS.test(value);
}

/**
 * True if `value` contains a control character not allowed in notes. Tab,
 * line feed and carriage return are allowed there.
 */
export function hasProhibitedNotesControlCharacters(value: string): boolean {
  return NOTES_CONTROL_CHARACTERS.test(value);
}

/**
 * The email-or-phone business invariant: at least one of them is non-blank.
 * Expects normalized values, in which an absent field is `""`.
 */
export function hasEmailOrPhone(contact: {
  email: string;
  phone: string;
}): boolean {
  return contact.email !== "" || contact.phone !== "";
}
