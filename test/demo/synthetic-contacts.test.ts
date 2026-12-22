import { describe, expect, it } from "vitest";
import seed from "../../docs/demo/synthetic-contacts.csv?raw";
import { contactSchema } from "../../src/domain/contacts";
import { HEADER } from "../helpers/sheets";

/** Minimal RFC 4180 parser: enough for the seed file's quoting. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (char === '"') {
        quoted = false;
      } else {
        field += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else if (char !== "\r") {
      field += char;
    }
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

describe("synthetic demo contacts (docs/demo/synthetic-contacts.csv)", () => {
  const [header, ...rows] = parseCsv(seed);

  it("has the worksheet contract header", () => {
    expect(header).toEqual(HEADER);
  });

  it("holds 25 canonical contacts with unique IDs and reserved example domains", () => {
    expect(rows).toHaveLength(25);
    const ids = new Set<string>();
    for (const row of rows) {
      const contact = Object.fromEntries(
        HEADER.map((name, index) => [String(name), row[index] ?? ""]),
      );
      expect(contactSchema.safeParse(contact).success).toBe(true);
      ids.add(String(contact["contact_id"]));
      if (contact["email"] !== "") {
        expect(contact["email"]).toMatch(/@example\.(com|org|net)$/);
      }
    }
    expect(ids.size).toBe(rows.length);
  });
});
