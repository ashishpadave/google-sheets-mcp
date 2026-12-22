/**
 * The contact search use case (FR-03, operational limits section 2).
 *
 * Search reads every contact through the `ContactRepository` port and
 * filters in memory: the dataset is bounded (5,000 contacts) and the
 * repository fails rather than truncate a larger worksheet, so a search
 * never silently misses contacts. Reads do not pass through the write
 * coordinator (ADR-004) and search never writes.
 *
 * Matching is a case-insensitive substring match of the trimmed query
 * against `name`, `email`, `phone` and `company`. `notes` is not searched.
 * Results keep worksheet order and contain only the documented contact
 * fields.
 */
import { z } from "zod";
import { type Contact, characterLength } from "../../domain/contacts";
import type { ContactRepository } from "./contact-repository";

/** Approved search limits (operational limits, sections 1 and 2). */
export const SEARCH_LIMITS = {
  queryMaxLength: 200,
  defaultLimit: 20,
  maxLimit: 100,
} as const;

/** The fields a query is matched against, in this order. */
export const SEARCHABLE_FIELDS = ["name", "email", "phone", "company"] as const;

/** The documented contact fields a result contains, in worksheet order. */
export const CONTACT_RESULT_FIELDS = [
  "contact_id",
  "name",
  "email",
  "phone",
  "company",
  "notes",
  "created_at",
  "updated_at",
] as const satisfies readonly (keyof Contact)[];

/**
 * Search input. The query is trimmed, then must be 1-200 characters
 * (Unicode code points, as for contact fields). `limit` is an integer from
 * 1 to 100 and defaults to 20. Unknown keys are rejected, so a caller cannot
 * pass a spreadsheet, worksheet or range.
 */
export const searchContactsInputSchema = z
  .object({
    query: z
      .string()
      .trim()
      .min(1, "Query must not be empty")
      .refine(
        (query) => characterLength(query) <= SEARCH_LIMITS.queryMaxLength,
        `Query must be at most ${SEARCH_LIMITS.queryMaxLength} characters`,
      )
      .describe(
        `Text to look for: 1-${SEARCH_LIMITS.queryMaxLength} characters after trimming.`,
      ),
    limit: z
      .number()
      .int("Limit must be a whole number")
      .min(1, "Limit must be at least 1")
      .max(
        SEARCH_LIMITS.maxLimit,
        `Limit must be at most ${SEARCH_LIMITS.maxLimit}`,
      )
      .default(SEARCH_LIMITS.defaultLimit)
      .describe(
        `Maximum number of contacts to return: 1-${SEARCH_LIMITS.maxLimit}, default ${SEARCH_LIMITS.defaultLimit}.`,
      ),
  })
  .strict();

export type SearchContactsInput = z.input<typeof searchContactsInputSchema>;

export interface SearchContactsResult {
  /** Matching contacts, in worksheet order, at most `limit` of them. */
  readonly contacts: Contact[];
  /** Number of contacts in `contacts`. */
  readonly count: number;
}

/**
 * Searches the configured contact register.
 *
 * Throws a `ZodError` for invalid input, before anything is read, and
 * propagates `ContactRepositoryError` from the repository unchanged.
 */
export async function searchContacts(
  repository: ContactRepository,
  input: SearchContactsInput,
): Promise<SearchContactsResult> {
  const { query, limit } = searchContactsInputSchema.parse(input);
  const needle = query.toLowerCase();

  const contacts: Contact[] = [];
  for (const contact of await repository.findAll()) {
    if (contacts.length >= limit) {
      break;
    }
    if (
      SEARCHABLE_FIELDS.some((field) =>
        contact[field].toLowerCase().includes(needle),
      )
    ) {
      contacts.push(toResultContact(contact));
    }
  }
  return { contacts, count: contacts.length };
}

/** A copy holding exactly the documented contact fields. */
function toResultContact(contact: Contact): Contact {
  return {
    contact_id: contact.contact_id,
    name: contact.name,
    email: contact.email,
    phone: contact.phone,
    company: contact.company,
    notes: contact.notes,
    created_at: contact.created_at,
    updated_at: contact.updated_at,
  };
}
