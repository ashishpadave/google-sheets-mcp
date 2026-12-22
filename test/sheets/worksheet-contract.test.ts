import { describe, expect, it } from "vitest";
import { ContactRepositoryError } from "../../src/application/contacts/contact-repository";
import {
  appendRange,
  assertHeaderRow,
  type CellValue,
  contactToRow,
  dataRange,
  headerRange,
  MAX_CONTACTS,
  parseDataRows,
  quoteSheetName,
  rowRange,
  WORKSHEET_COLUMNS,
} from "../../src/sheets/worksheet-contract";
import { contactRow, HEADER, testContact } from "../helpers/sheets";

function thrown(fn: () => unknown): ContactRepositoryError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ContactRepositoryError);
    return error as ContactRepositoryError;
  }
  throw new Error("did not throw");
}

describe("worksheet columns", () => {
  it("are the eight contract headers, in order", () => {
    expect(WORKSHEET_COLUMNS).toEqual([
      "contact_id",
      "name",
      "email",
      "phone",
      "company",
      "notes",
      "created_at",
      "updated_at",
    ]);
  });

  it("supports at most 5,000 contacts", () => {
    expect(MAX_CONTACTS).toBe(5_000);
  });
});

describe("A1 ranges", () => {
  it("quote the worksheet title and double embedded quotes", () => {
    expect(quoteSheetName("Contacts")).toBe("'Contacts'");
    expect(quoteSheetName("Bob's list!")).toBe("'Bob''s list!'");
  });

  it("cover the whole header row, the data columns A:H and one data row", () => {
    expect(headerRange("My Sheet")).toBe("'My Sheet'!1:1");
    expect(dataRange("My Sheet")).toBe("'My Sheet'!A2:H");
    expect(appendRange("My Sheet")).toBe("'My Sheet'!A:H");
    expect(rowRange("My Sheet", 2)).toBe("'My Sheet'!A2:H2");
    expect(rowRange("My Sheet", 5001)).toBe("'My Sheet'!A5001:H5001");
  });

  it("refuse to address the header row or a non-row", () => {
    expect(() => rowRange("S", 1)).toThrow(RangeError);
    expect(() => rowRange("S", 2.5)).toThrow(RangeError);
  });
});

describe("header row", () => {
  it("accepts exactly the eight contract headers", () => {
    expect(() => assertHeaderRow(HEADER)).not.toThrow();
  });

  const mismatches: [string, CellValue[]][] = [
    ["an empty row", []],
    ["a missing header", HEADER.slice(0, 7)],
    ["a missing middle header", HEADER.filter((h) => h !== "phone")],
    ["an additional header", [...HEADER, "record_version"]],
    ["an additional header after a gap", [...HEADER, "", "extra"]],
    [
      "a renamed header",
      HEADER.map((h) => (h === "email" ? "email_address" : h)),
    ],
    [
      "a header in another case",
      HEADER.map((h) => (h === "name" ? "Name" : h)),
    ],
    [
      "a header with surrounding spaces",
      HEADER.map((h) => (h === "notes" ? " notes" : h)),
    ],
    [
      "reordered headers",
      [HEADER[1], HEADER[0], ...HEADER.slice(2)] as CellValue[],
    ],
    ["a non-string header", HEADER.map((h, i) => (i === 7 ? 0 : h))],
  ];
  it.each(mismatches)("rejects %s as a contract error", (_, row) => {
    const error = thrown(() => assertHeaderRow(row));
    expect(error.code).toBe("SHEET_SCHEMA_MISMATCH");
    expect(error.reason).toBe("HEADER_MISMATCH");
  });
});

describe("data rows", () => {
  it("map columns A to H to the contact fields, in worksheet order", () => {
    const a = testContact(0, {
      phone: "+44 20 7946 0000",
      notes: "Line one\nline two",
      updated_at: "2026-12-02T09:30:00Z",
    });
    const b = testContact(1);
    const stored = parseDataRows([contactRow(a), contactRow(b)]);
    expect(stored).toEqual([
      { contact: a, row: 2 },
      { contact: b, row: 3 },
    ]);
    expect(Object.keys(stored[0]?.contact ?? {})).toEqual([
      ...WORKSHEET_COLUMNS,
    ]);
  });

  it("treat omitted trailing cells as empty strings", () => {
    const contact = testContact(0);
    // phone, notes and updated_at blank: Google omits only the trailing ones.
    const row = contactRow(contact).slice(0, 7);
    expect(parseDataRows([row])).toEqual([{ contact, row: 2 }]);
    const short = testContact(1, {
      company: "",
      created_at: "2026-12-01T10:00:00Z",
    });
    expect(parseDataRows([contactRow(short)])[0]?.contact).toEqual(short);
  });

  it("skip entirely blank rows, keeping the row numbers of the others", () => {
    const a = testContact(0);
    const b = testContact(1);
    const stored = parseDataRows([
      [],
      contactRow(a),
      ["", "", "", "", "", "", "", ""],
      [""],
      contactRow(b),
    ]);
    expect(stored).toEqual([
      { contact: a, row: 3 },
      { contact: b, row: 6 },
    ]);
  });

  it("return nothing for an empty data range", () => {
    expect(parseDataRows([])).toEqual([]);
  });

  const malformed: [string, CellValue[], string[]][] = [
    [
      "whitespace only",
      ["", " "],
      ["contact_id", "name", "created_at", "email"],
    ],
    [
      "a missing contact ID",
      ["", ...contactRow(testContact(0)).slice(1)],
      ["contact_id"],
    ],
    [
      "an upper-case contact ID",
      contactRow(
        testContact(0, { contact_id: testContact(0).contact_id.toUpperCase() }),
      ),
      ["contact_id"],
    ],
    [
      "an untrimmed name",
      contactRow(testContact(0, { name: " Ann " })),
      ["name"],
    ],
    [
      "a non-canonical email",
      contactRow(testContact(0, { email: "Ann@Example.com" })),
      ["email"],
    ],
    [
      "neither email nor phone",
      contactRow(testContact(0, { email: "", phone: "" })),
      ["email"],
    ],
    [
      "a non-UTC timestamp",
      contactRow(testContact(0, { created_at: "2026-12-01T10:00:00+01:00" })),
      ["created_at"],
    ],
    [
      "a number cell",
      contactRow(testContact(0)).map((v, i) => (i === 3 ? 4420794600 : v)),
      ["phone"],
    ],
    [
      "a boolean cell",
      contactRow(testContact(0)).map((v, i) => (i === 4 ? true : v)),
      ["company"],
    ],
  ];
  it.each(malformed)(
    "report a row with %s as a data-integrity error",
    (_, cells, fields) => {
      const error = thrown(() =>
        parseDataRows([contactRow(testContact(1)), cells]),
      );
      expect(error.code).toBe("SHEET_SCHEMA_MISMATCH");
      expect(error.reason).toBe("INVALID_CONTACT_ROW");
      expect(error.row).toBe(3);
      expect(error.fields).toEqual(fields);
    },
  );

  it("never put a cell value in a data-integrity error", () => {
    const secret = "Confidential Name ";
    const error = thrown(() =>
      parseDataRows([contactRow(testContact(0, { name: secret }))]),
    );
    expect(JSON.stringify({ ...error })).not.toContain(secret.trim());
    expect(error.message).not.toContain(secret.trim());
  });

  it("report a duplicate contact ID instead of choosing a row", () => {
    const a = testContact(0);
    const error = thrown(() =>
      parseDataRows([
        contactRow(a),
        contactRow(testContact(1)),
        contactRow({ ...a, name: "Someone Else" }),
      ]),
    );
    expect(error.code).toBe("SHEET_SCHEMA_MISMATCH");
    expect(error.reason).toBe("DUPLICATE_CONTACT_ID");
    expect(error.row).toBe(4);
  });

  it("reject a row wider than columns A to H as an invalid response", () => {
    const error = thrown(() =>
      parseDataRows([[...contactRow(testContact(0)), "extra"]]),
    );
    expect(error.reason).toBe("INVALID_RESPONSE");
  });
});

describe("capacity", () => {
  const rows = (count: number) =>
    Array.from({ length: count }, (_, n) => contactRow(testContact(n + 10)));

  it("accepts exactly the maximum number of contacts", () => {
    expect(parseDataRows(rows(MAX_CONTACTS))).toHaveLength(MAX_CONTACTS);
  });

  it("rejects one contact more than the maximum, without truncating", () => {
    const error = thrown(() => parseDataRows(rows(MAX_CONTACTS + 1)));
    expect(error.code).toBe("SHEET_SCHEMA_MISMATCH");
    expect(error.reason).toBe("CAPACITY_EXCEEDED");
  });

  it("does not count blank rows as contacts", () => {
    const withBlanks = [...rows(3), [], [], ...rows(2).map(() => [])];
    expect(parseDataRows(withBlanks, 3)).toHaveLength(3);
    expect(() => parseDataRows([...rows(4), []], 3)).toThrow(
      ContactRepositoryError,
    );
  });
});

describe("contact to row", () => {
  it("gives the eight values in column order and nothing else", () => {
    const contact = testContact(2, { phone: "=1+1", notes: "+cmd" });
    const withExtra = {
      ...contact,
      record_version: "f".repeat(64),
    } as typeof contact;
    expect(contactToRow(withExtra)).toEqual(contactRow(contact));
    expect(contactToRow(withExtra)).toHaveLength(8);
  });
});
