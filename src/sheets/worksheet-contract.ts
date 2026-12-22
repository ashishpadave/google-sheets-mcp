/**
 * The contact worksheet contract (architecture, section 6).
 *
 * Row 1 holds exactly the eight headers below, in this order and case.
 * Contact data starts at row 2, one contact per row, in columns A to H. All
 * values are strings; an absent optional value is an empty cell. Nothing
 * here creates, repairs or reorders a worksheet: a sheet that does not meet
 * the contract is reported, never changed.
 */
import { ContactRepositoryError } from "../application/contacts/contact-repository";
import { type Contact, contactSchema } from "../domain/contacts";

/** The header row, which is also the column order: A to H. */
export const WORKSHEET_COLUMNS = [
  "contact_id",
  "name",
  "email",
  "phone",
  "company",
  "notes",
  "created_at",
  "updated_at",
] as const satisfies readonly (keyof Contact)[];

// Compile-time check that every Contact field has a column.
type MissingColumns = Exclude<
  keyof Contact,
  (typeof WORKSHEET_COLUMNS)[number]
>;
const _everyFieldHasAColumn: [MissingColumns] extends [never] ? true : never =
  true;
void _everyFieldHasAColumn;

/** Approved maximum number of contacts (operational limits, section 2). */
export const MAX_CONTACTS = 5_000;

/** The first data row; row 1 is the header. */
export const FIRST_DATA_ROW = 2;

/** A cell as the Sheets API returns it with `valueRenderOption=FORMULA`. */
export type CellValue = string | number | boolean;

/** Quotes a worksheet title for A1 notation: `'It''s'`. */
export function quoteSheetName(sheetName: string): string {
  return `'${sheetName.replaceAll("'", "''")}'`;
}

/** The whole of row 1, so an additional header past column H is seen. */
export function headerRange(sheetName: string): string {
  return `${quoteSheetName(sheetName)}!1:1`;
}

/** Columns A to H from the first data row to the last row with data. */
export function dataRange(sheetName: string): string {
  return `${quoteSheetName(sheetName)}!A${FIRST_DATA_ROW}:H`;
}

/** The table `values.append` extends: the header and data, columns A to H. */
export function appendRange(sheetName: string): string {
  return `${quoteSheetName(sheetName)}!A:H`;
}

/** Columns A to H of one worksheet row. */
export function rowRange(sheetName: string, row: number): string {
  if (!Number.isInteger(row) || row < FIRST_DATA_ROW) {
    throw new RangeError("Not a data row");
  }
  return `${quoteSheetName(sheetName)}!A${row}:H${row}`;
}

/**
 * Checks row 1 against the contract: exactly eight cells, each the exact
 * header string. Throws `HEADER_MISMATCH` otherwise. `cells` is the row as
 * returned by the API, which omits trailing empty cells.
 */
export function assertHeaderRow(cells: readonly CellValue[]): void {
  if (
    cells.length !== WORKSHEET_COLUMNS.length ||
    WORKSHEET_COLUMNS.some((header, index) => cells[index] !== header)
  ) {
    throw new ContactRepositoryError("HEADER_MISMATCH");
  }
}

/** A contact and the worksheet row it was read from. */
export interface StoredContact {
  readonly contact: Contact;
  readonly row: number;
}

/**
 * Maps the data rows (starting at row 2) to contacts, in worksheet order.
 *
 * - Missing trailing cells are empty strings.
 * - A row whose eight cells are all empty is skipped.
 * - Any other row must be a canonical contact under the domain's
 *   `contactSchema`; values are not trimmed, lowercased or otherwise
 *   repaired. A number or boolean cell is not a string and is rejected.
 * - More than `MAX_CONTACTS` contacts, or one ID on two rows, is an error.
 *
 * Errors name the row and the failing fields, never the values.
 */
export function parseDataRows(
  rows: readonly (readonly CellValue[])[],
  maxContacts: number = MAX_CONTACTS,
): StoredContact[] {
  const nonBlank: { cells: readonly CellValue[]; row: number }[] = [];
  rows.forEach((cells, index) => {
    if (cells.length > WORKSHEET_COLUMNS.length) {
      // The request asked for columns A to H only.
      throw new ContactRepositoryError("INVALID_RESPONSE", { status: 200 });
    }
    if (!cells.every((cell) => cell === "")) {
      nonBlank.push({ cells, row: FIRST_DATA_ROW + index });
    }
  });
  if (nonBlank.length > maxContacts) {
    throw new ContactRepositoryError("CAPACITY_EXCEEDED");
  }

  const rowsById = new Map<string, number>();
  return nonBlank.map(({ cells, row }) => {
    const contact = rowToContact(cells, row);
    const earlier = rowsById.get(contact.contact_id);
    if (earlier !== undefined) {
      throw new ContactRepositoryError("DUPLICATE_CONTACT_ID", { row });
    }
    rowsById.set(contact.contact_id, row);
    return { contact, row };
  });
}

function rowToContact(cells: readonly CellValue[], row: number): Contact {
  const nonString = WORKSHEET_COLUMNS.filter(
    (_, index) => typeof (cells[index] ?? "") !== "string",
  );
  if (nonString.length > 0) {
    throw new ContactRepositoryError("INVALID_CONTACT_ROW", {
      row,
      fields: nonString,
    });
  }
  const record = Object.fromEntries(
    WORKSHEET_COLUMNS.map((column, index) => [column, cells[index] ?? ""]),
  );
  const parsed = contactSchema.safeParse(record);
  if (!parsed.success) {
    throw new ContactRepositoryError("INVALID_CONTACT_ROW", {
      row,
      fields: issueFields(parsed.error),
    });
  }
  return parsed.data;
}

/** The top-level field names in a Zod error, without the values. */
export function issueFields(error: {
  readonly issues: readonly { readonly path: readonly PropertyKey[] }[];
}): string[] {
  const fields = new Set<string>();
  for (const issue of error.issues) {
    const field = issue.path[0];
    if (typeof field === "string") {
      fields.add(field);
    }
  }
  return [...fields];
}

/** The contact's eight values in column order. `record_version` is not stored. */
export function contactToRow(contact: Contact): string[] {
  return WORKSHEET_COLUMNS.map((column) => contact[column]);
}
