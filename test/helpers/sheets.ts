/**
 * Test fixtures for the Google Sheets repository.
 *
 * `fakeSheetsApi` answers the four Sheets API calls the adapter makes from
 * an in-memory spreadsheet, as Google documents them: trailing empty cells
 * and rows are left out, and append adds a row after the table. Every
 * request is recorded. No network access or credentials are involved.
 */
import { vi } from "vitest";
import type { Contact } from "../../src/domain/contacts";
import { deriveContactId } from "../../src/domain/contacts";
import type { AccessTokenProvider } from "../../src/google/access-token-provider";
import type { CellValue } from "../../src/sheets/worksheet-contract";
import { jsonResponse, type RecordedRequest } from "./google";

export const TEST_SPREADSHEET_ID = "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-";
export const TEST_SHEET_NAME = "Contacts";
export const TEST_ACCESS_TOKEN = "ya29.sheets-test-access-token-secret";

export const SHEETS_URL = `https://sheets.googleapis.com/v4/spreadsheets/${TEST_SPREADSHEET_ID}`;

export const HEADER: CellValue[] = [
  "contact_id",
  "name",
  "email",
  "phone",
  "company",
  "notes",
  "created_at",
  "updated_at",
];

export function testTokenProvider(
  token: string = TEST_ACCESS_TOKEN,
): AccessTokenProvider & { getAccessToken: ReturnType<typeof vi.fn> } {
  return { getAccessToken: vi.fn(async () => token) };
}

const IDEMPOTENCY_KEYS = [
  "0f8fad5b-d9cb-469f-a165-70867728950e",
  "7c9e6679-7425-40de-944b-e07fc1f90ae7",
  "16fd2706-8baf-433b-82eb-8c7fada847da",
  "886313e1-3b8a-5372-9b90-0c9aee199e5d",
];

/** A canonical contact. `n` selects a distinct, stable ID. */
export function testContact(n = 0, overrides: Partial<Contact> = {}): Contact {
  const key =
    IDEMPOTENCY_KEYS[n] ??
    `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
  return {
    contact_id: deriveContactId(key),
    name: `Test Person ${n}`,
    email: `person${n}@example.com`,
    phone: "",
    company: "Example Ltd",
    notes: "",
    created_at: "2026-12-01T10:00:00.000Z",
    updated_at: "",
    ...overrides,
  };
}

export function contactRow(contact: Contact): CellValue[] {
  return [
    contact.contact_id,
    contact.name,
    contact.email,
    contact.phone,
    contact.company,
    contact.notes,
    contact.created_at,
    contact.updated_at,
  ];
}

export interface FakeSheet {
  title: string;
  sheetType?: string;
  /** Row 1 is the header. A row may be shorter than eight cells. */
  rows: CellValue[][];
}

export interface FakeSheetsApiOptions {
  sheets: FakeSheet[];
  /** Answers a request instead of the fake, when it returns a response. */
  override?: (
    request: RecordedRequest,
  ) => Response | Promise<Response> | undefined;
}

export function fakeSheetsApi(options: FakeSheetsApiOptions) {
  const requests: RecordedRequest[] = [];
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    const request = { url, init };
    requests.push(request);
    const overridden = await options.override?.(request);
    if (overridden !== undefined) {
      return overridden;
    }
    return answer(options.sheets, request);
  });
  return {
    fetch,
    requests,
    /** Requests that would change the spreadsheet. */
    writes: () => requests.filter((r) => (r.init.method ?? "GET") !== "GET"),
    sheet: (title: string) => {
      const sheet = options.sheets.find((s) => s.title === title);
      if (sheet === undefined) {
        throw new Error(`no sheet ${title}`);
      }
      return sheet;
    },
  };
}

function answer(sheets: FakeSheet[], { url, init }: RecordedRequest): Response {
  const parsed = new URL(url);
  const prefix = `/v4/spreadsheets/${TEST_SPREADSHEET_ID}`;
  if (!parsed.pathname.startsWith(prefix)) {
    return jsonResponse(404, { error: { code: 404 } });
  }
  const rest = decodeURIComponent(parsed.pathname.slice(prefix.length));
  const method = init.method ?? "GET";

  if (rest === "" && method === "GET") {
    return jsonResponse(200, {
      sheets: sheets.map((sheet) => ({
        properties: {
          title: sheet.title,
          ...(sheet.sheetType === undefined || sheet.sheetType === "GRID"
            ? {}
            : { sheetType: sheet.sheetType }),
        },
      })),
    });
  }

  if (rest === "/values:batchGet" && method === "GET") {
    const valueRanges = [];
    for (const range of parsed.searchParams.getAll("ranges")) {
      const { sheet, cells } = resolve(sheets, range);
      if (sheet === undefined) {
        return jsonResponse(400, {
          error: { message: "Unable to parse range" },
        });
      }
      valueRanges.push(readRange(sheet, cells));
    }
    return jsonResponse(200, {
      spreadsheetId: TEST_SPREADSHEET_ID,
      valueRanges,
    });
  }

  const body = JSON.parse(String(init.body)) as { values: CellValue[][] };
  const [row] = body.values;
  if (rest.endsWith(":append") && method === "POST" && row !== undefined) {
    const { sheet } = resolve(sheets, rest.slice("/values/".length, -7));
    if (sheet === undefined) {
      return jsonResponse(400, {});
    }
    const last = lastDataRow(sheet.rows);
    sheet.rows.splice(last, 0, [...row]);
    return jsonResponse(200, { updates: { updatedRows: 1 } });
  }
  if (rest.startsWith("/values/") && method === "PUT" && row !== undefined) {
    const { sheet, cells } = resolve(sheets, rest.slice("/values/".length));
    const match = /^A(\d+):H(\d+)$/.exec(cells);
    if (sheet === undefined || match === null || match[1] !== match[2]) {
      return jsonResponse(400, {});
    }
    const index = Number(match[1]) - 1;
    while (sheet.rows.length <= index) {
      sheet.rows.push([]);
    }
    sheet.rows[index] = [...row];
    return jsonResponse(200, { updatedRows: 1 });
  }
  return jsonResponse(400, {});
}

function resolve(
  sheets: FakeSheet[],
  range: string,
): { sheet: FakeSheet | undefined; cells: string } {
  const match = /^'((?:[^']|'')*)'!(.+)$/.exec(range);
  if (match === null) {
    return { sheet: undefined, cells: "" };
  }
  const title = (match[1] ?? "").replaceAll("''", "'");
  return {
    sheet: sheets.find((s) => s.title === title && s.sheetType !== "OBJECT"),
    cells: match[2] ?? "",
  };
}

function quote(title: string): string {
  return `'${title.replaceAll("'", "''")}'`;
}

function trimRow(row: readonly CellValue[]): CellValue[] {
  const copy = [...row];
  while (copy.length > 0 && copy[copy.length - 1] === "") {
    copy.pop();
  }
  return copy;
}

function lastDataRow(rows: readonly (readonly CellValue[])[]): number {
  let last = rows.length;
  while (last > 0 && trimRow(rows[last - 1] ?? []).length === 0) {
    last--;
  }
  return last;
}

function readRange(sheet: FakeSheet, cells: string) {
  if (cells === "1:1") {
    const header = trimRow(sheet.rows[0] ?? []);
    return {
      range: `${quote(sheet.title)}!A1:Z1`,
      majorDimension: "ROWS",
      ...(header.length === 0 ? {} : { values: [header] }),
    };
  }
  if (cells === "A2:H") {
    const rows = sheet.rows
      .slice(1, lastDataRow(sheet.rows))
      .map((row) => trimRow(row.slice(0, 8)));
    return {
      range: `${quote(sheet.title)}!A2:H${Math.max(1000, rows.length + 1)}`,
      majorDimension: "ROWS",
      ...(rows.length === 0 ? {} : { values: rows }),
    };
  }
  throw new Error(`unsupported range ${cells}`);
}
