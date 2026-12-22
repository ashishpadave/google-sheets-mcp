import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ContactRepositoryError } from "../../src/application/contacts/contact-repository";
import { parseConfig } from "../../src/config/config";
import {
  GoogleSheetsContactRepository,
  getIsolateContactRepository,
} from "../../src/sheets/google-sheets-contact-repository";
import type { CellValue } from "../../src/sheets/worksheet-contract";
import {
  createTestServiceAccount,
  expectNoConsoleOutput,
  expectNoSecrets,
  jsonResponse,
  serviceAccountJson,
  spyOnConsole,
  type TestServiceAccount,
} from "../helpers/google";
import {
  contactRow,
  type FakeSheetsApiOptions,
  fakeSheetsApi,
  HEADER,
  TEST_ACCESS_TOKEN,
  TEST_SHEET_NAME,
  TEST_SPREADSHEET_ID,
  testContact,
  testTokenProvider,
} from "../helpers/sheets";

let consoleSpies: ReturnType<typeof spyOnConsole>;
beforeEach(() => {
  consoleSpies = spyOnConsole();
});
afterEach(() => {
  expectNoConsoleOutput(consoleSpies);
});

const A = testContact(0);
const B = testContact(1, { phone: "+1 555 0100", email: "" });
const C = testContact(2, { notes: "Met at the\nconference" });

function setup(
  rows: CellValue[][] = [HEADER, contactRow(A), contactRow(B), contactRow(C)],
  options: Partial<FakeSheetsApiOptions> & { sheetName?: string } = {},
) {
  const sheetName = options.sheetName ?? TEST_SHEET_NAME;
  const api = fakeSheetsApi({
    sheets: options.sheets ?? [
      { title: "Other", rows: [["x"]] },
      { title: sheetName, rows },
    ],
    ...(options.override === undefined ? {} : { override: options.override }),
  });
  const repository = new GoogleSheetsContactRepository({
    config: { spreadsheetId: TEST_SPREADSHEET_ID, sheetName },
    tokenProvider: testTokenProvider(),
    fetch: api.fetch,
    sleep: async () => undefined,
  });
  return { api, repository, sheet: () => api.sheet(sheetName) };
}

async function failure(
  promise: Promise<unknown>,
): Promise<ContactRepositoryError> {
  const error = await promise.then(
    () => {
      throw new Error("did not fail");
    },
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ContactRepositoryError);
  expectNoSecrets(error, [TEST_ACCESS_TOKEN, A.name, A.email, C.notes]);
  return error as ContactRepositoryError;
}

const isMetadata = (url: string) =>
  new URL(url).pathname.endsWith(TEST_SPREADSHEET_ID);

describe("worksheet validation", () => {
  it("reports a missing worksheet and sends nothing else", async () => {
    const { api, repository } = setup(undefined, {
      sheets: [{ title: "Sheet1", rows: [HEADER] }],
    });
    for (const operation of [
      () => repository.findAll(),
      () => repository.append(A),
      () => repository.update(A.contact_id, A),
    ]) {
      const error = await failure(operation());
      expect(error.code).toBe("SHEET_NOT_FOUND");
      expect(error.reason).toBe("WORKSHEET_NOT_FOUND");
    }
    expect(api.requests.every((r) => isMetadata(r.url))).toBe(true);
    expect(api.writes()).toHaveLength(0);
  });

  it("matches the worksheet title exactly and only as a grid sheet", async () => {
    const lower = setup(undefined, {
      sheets: [{ title: "contacts", rows: [HEADER] }],
    });
    expect((await failure(lower.repository.findAll())).reason).toBe(
      "WORKSHEET_NOT_FOUND",
    );
    const chart = setup(undefined, {
      sheets: [{ title: TEST_SHEET_NAME, sheetType: "OBJECT", rows: [] }],
    });
    expect((await failure(chart.repository.findAll())).reason).toBe(
      "WORKSHEET_NOT_FOUND",
    );
  });

  it("reports a missing spreadsheet", async () => {
    const { repository } = setup(undefined, {
      override: () => jsonResponse(404, { error: { message: "not found" } }),
    });
    const error = await failure(repository.findAll());
    expect(error.code).toBe("SHEET_NOT_FOUND");
    expect(error.reason).toBe("SPREADSHEET_NOT_FOUND");
  });

  it.each([
    ["a missing header", HEADER.slice(0, 7)],
    ["an additional header", [...HEADER, "tags"]],
    [
      "a renamed header",
      HEADER.map((h) => (h === "company" ? "organisation" : h)),
    ],
    ["reordered headers", [...HEADER].reverse()],
    ["no header row", []],
  ])("rejects %s without writing anything", async (_, header) => {
    const { api, repository, sheet } = setup([header, contactRow(A)]);
    const before = structuredClone(sheet().rows);
    for (const operation of [
      () => repository.findAll(),
      () => repository.findById(A.contact_id),
      () => repository.append(B),
      () => repository.update(A.contact_id, { ...A, name: "Changed" }),
    ]) {
      const error = await failure(operation());
      expect(error.code).toBe("SHEET_SCHEMA_MISMATCH");
      expect(error.reason).toBe("HEADER_MISMATCH");
    }
    expect(api.writes()).toHaveLength(0);
    expect(sheet().rows).toEqual(before);
  });

  it("reads the worksheet's name and ID from configuration only", async () => {
    const { api, repository } = setup([HEADER, contactRow(A)], {
      sheetName: "Bob's contacts",
    });
    await repository.findAll();
    const ranges = api.requests.flatMap((r) =>
      new URL(r.url).searchParams.getAll("ranges"),
    );
    expect(ranges).toEqual(["'Bob''s contacts'!1:1", "'Bob''s contacts'!A2:H"]);
    expect(
      api.requests.every((r) =>
        r.url.startsWith(
          `https://sheets.googleapis.com/v4/spreadsheets/${TEST_SPREADSHEET_ID}`,
        ),
      ),
    ).toBe(true);
  });
});

describe("validation cache", () => {
  it("checks worksheet metadata once, then reuses the result", async () => {
    const { api, repository } = setup();
    await repository.findAll();
    await repository.findById(A.contact_id);
    await repository.append(testContact(3));
    expect(api.requests.filter((r) => isMetadata(r.url))).toHaveLength(1);
  });

  it("still checks the header on every read", async () => {
    const { repository, sheet } = setup();
    await repository.findAll();
    sheet().rows[0] = [...HEADER].reverse();
    expect((await failure(repository.findAll())).reason).toBe(
      "HEADER_MISMATCH",
    );
  });

  it("does not cache a failed validation", async () => {
    const { api, repository, sheet } = setup([HEADER.slice(1), contactRow(A)]);
    await failure(repository.findAll());
    sheet().rows[0] = [...HEADER];
    await expect(repository.findAll()).resolves.toEqual([A]);
    expect(api.requests.filter((r) => isMetadata(r.url))).toHaveLength(2);
  });

  it("forgets a successful validation after any failure", async () => {
    let failNext = false;
    const { api, repository } = setup(undefined, {
      override: (r) => {
        if (failNext && !isMetadata(r.url)) {
          failNext = false;
          return jsonResponse(400, {});
        }
        return undefined;
      },
    });
    await repository.findAll();
    failNext = true;
    await failure(repository.findAll());
    await repository.findAll();
    expect(api.requests.filter((r) => isMetadata(r.url))).toHaveLength(2);
  });

  it("validates the header before the first append", async () => {
    const { api, repository } = setup([HEADER.slice(0, 7)]);
    const error = await failure(repository.append(A));
    expect(error.reason).toBe("HEADER_MISMATCH");
    expect(api.writes()).toHaveLength(0);
  });

  it.each([
    ["reordered", [...HEADER].reverse()],
    ["extended", [...HEADER, "tags"]],
    ["removed", []],
  ])(
    "re-checks the header before every append, even with a warm cache (%s)",
    async (_, header) => {
      const { api, repository, sheet } = setup();
      await repository.findAll();
      await repository.append(testContact(3));
      expect(api.writes()).toHaveLength(1);

      sheet().rows[0] = header;
      const before = structuredClone(sheet().rows);
      const error = await failure(repository.append(testContact(4)));
      expect(error.reason).toBe("HEADER_MISMATCH");
      expect(api.writes()).toHaveLength(1);
      expect(sheet().rows).toEqual(before);
    },
  );

  it("reads the header immediately before each append request", async () => {
    const { api, repository } = setup();
    await repository.findAll();
    const start = api.requests.length;
    await repository.append(testContact(3));
    const sent = api.requests.slice(start).map((r) => ({
      method: r.init.method ?? "GET",
      ranges: new URL(r.url).searchParams.getAll("ranges"),
    }));
    expect(sent).toEqual([
      { method: "GET", ranges: ["'Contacts'!1:1"] },
      { method: "POST", ranges: [] },
    ]);
  });

  it("does not append to a worksheet deleted after a warm check", async () => {
    const { api, repository } = setup();
    await repository.findAll();
    api.sheet(TEST_SHEET_NAME).title = "Renamed";
    const error = await failure(repository.append(testContact(3)));
    expect(error.reason).toBe("REQUEST_REJECTED");
    expect(api.writes()).toHaveLength(0);
    // The failure cleared the cache: the next operation reports the cause.
    expect((await failure(repository.append(testContact(3)))).reason).toBe(
      "WORKSHEET_NOT_FOUND",
    );
  });
});

describe("findAll", () => {
  it("returns every contact in worksheet order", async () => {
    const { repository } = setup();
    await expect(repository.findAll()).resolves.toEqual([A, B, C]);
  });

  it("returns an empty list for a worksheet with only the header", async () => {
    const { repository } = setup([HEADER]);
    await expect(repository.findAll()).resolves.toEqual([]);
  });

  it("skips blank rows and normalizes omitted trailing cells", async () => {
    const { repository } = setup([
      HEADER,
      [],
      contactRow(A).slice(0, 7),
      ["", "", ""],
      contactRow(B),
    ]);
    await expect(repository.findAll()).resolves.toEqual([A, B]);
  });

  it("never returns record_version or the row number", async () => {
    const { repository } = setup();
    const [first] = await repository.findAll();
    expect(Object.keys(first ?? {}).sort()).toEqual(
      [...HEADER].map(String).sort(),
    );
  });

  it("reports malformed rows and duplicate IDs as data-integrity errors", async () => {
    const malformed = setup([
      HEADER,
      contactRow(A),
      contactRow({ ...B, email: "B@EXAMPLE.COM" }),
    ]);
    const invalid = await failure(malformed.repository.findAll());
    expect(invalid.reason).toBe("INVALID_CONTACT_ROW");
    expect(invalid.row).toBe(3);

    const duplicated = setup([HEADER, contactRow(A), contactRow(A)]);
    expect((await failure(duplicated.repository.findAll())).reason).toBe(
      "DUPLICATE_CONTACT_ID",
    );
  });

  it("detects an over-capacity worksheet rather than truncating", async () => {
    const rows: CellValue[][] = [HEADER];
    for (let n = 0; n <= 5_000; n++) {
      rows.push(contactRow(testContact(n + 10)));
    }
    const over = setup(rows);
    expect((await failure(over.repository.findAll())).reason).toBe(
      "CAPACITY_EXCEEDED",
    );

    rows.pop();
    const full = setup(rows);
    await expect(full.repository.findAll()).resolves.toHaveLength(5_000);
  });
});

describe("findById", () => {
  it("returns the matching contact", async () => {
    const { repository } = setup();
    await expect(repository.findById(B.contact_id)).resolves.toEqual(B);
  });

  it("returns null when no contact has the ID", async () => {
    const { repository } = setup();
    await expect(
      repository.findById(testContact(3).contact_id),
    ).resolves.toBeNull();
  });

  it("matches the ID exactly and rejects a non-canonical one before reading", async () => {
    const { api, repository } = setup();
    const error = await failure(
      repository.findById(A.contact_id.toUpperCase()),
    );
    expect(error.code).toBe("VALIDATION_ERROR");
    expect(error.reason).toBe("INVALID_CONTACT_ID");
    expect(api.requests).toHaveLength(0);
  });

  it("reports a duplicate ID instead of choosing one", async () => {
    const { repository } = setup([
      HEADER,
      contactRow(A),
      contactRow({ ...A, name: "Other" }),
    ]);
    const error = await failure(repository.findById(A.contact_id));
    expect(error.reason).toBe("DUPLICATE_CONTACT_ID");
  });

  it("fails on a malformed or over-capacity worksheet even when the ID is present", async () => {
    const malformed = setup([
      HEADER,
      contactRow(A),
      contactRow({ ...B, created_at: "yesterday" }),
    ]);
    const invalid = await failure(malformed.repository.findById(A.contact_id));
    expect(invalid.reason).toBe("INVALID_CONTACT_ROW");
    expect(invalid.row).toBe(3);

    const rows: CellValue[][] = [HEADER, contactRow(A)];
    for (let n = 0; n < 5_000; n++) {
      rows.push(contactRow(testContact(n + 10)));
    }
    const over = setup(rows);
    expect((await failure(over.repository.findById(A.contact_id))).reason).toBe(
      "CAPACITY_EXCEEDED",
    );
  });
});

describe("append", () => {
  it("appends the eight values once, in column order, with RAW input", async () => {
    const { api, repository, sheet } = setup();
    const D = testContact(3, { name: '=HYPERLINK("x")', phone: "+44 1" });
    await repository.append(D);

    const writes = api.writes();
    expect(writes).toHaveLength(1);
    const [write] = writes;
    const url = new URL(write?.url ?? "");
    expect(decodeURIComponent(url.pathname)).toMatch(/'Contacts'!A:H:append$/);
    expect(url.searchParams.get("valueInputOption")).toBe("RAW");
    expect(JSON.parse(String(write?.init.body))).toEqual({
      majorDimension: "ROWS",
      values: [contactRow(D)],
    });
    expect(sheet().rows.at(-1)).toEqual(contactRow(D));
    await expect(repository.findAll()).resolves.toEqual([A, B, C, D]);
  });

  it.each([
    ["a non-canonical contact", { ...A, email: " A@Example.com " }, ["email"]],
    [
      "a contact with record_version",
      { ...A, record_version: "0".repeat(64) },
      [],
    ],
    ["a contact without a name", { ...A, name: "" }, ["name"]],
  ])("rejects %s before sending anything", async (_, contact, fields) => {
    const { api, repository } = setup();
    const error = await failure(repository.append(contact as typeof A));
    expect(error.code).toBe("VALIDATION_ERROR");
    expect(error.reason).toBe("INVALID_CONTACT");
    expect(error.fields).toEqual(fields);
    expect(api.requests).toHaveLength(0);
  });

  it("is not retried after an ambiguous failure", async () => {
    const { api, repository, sheet } = setup(undefined, {
      override: (r) =>
        r.init.method === "POST"
          ? new Response("boom", { status: 503 })
          : undefined,
    });
    const before = structuredClone(sheet().rows);
    const error = await failure(repository.append(testContact(3)));
    expect(error.outcomeUnknown).toBe(true);
    expect(api.writes()).toHaveLength(1);
    expect(sheet().rows).toEqual(before);
  });
});

describe("update", () => {
  it("overwrites only the target contact's A:H row, with RAW input", async () => {
    const { api, repository, sheet } = setup([
      HEADER,
      contactRow(A),
      [],
      contactRow(B),
      contactRow(C),
    ]);
    const changed = {
      ...B,
      company: "New Co",
      updated_at: "2026-12-22T08:00:00Z",
    };
    await repository.update(B.contact_id, changed);

    const writes = api.writes();
    expect(writes).toHaveLength(1);
    const url = new URL(writes[0]?.url ?? "");
    expect(decodeURIComponent(url.pathname)).toMatch(/'Contacts'!A4:H4$/);
    expect(url.searchParams.get("valueInputOption")).toBe("RAW");
    expect(writes[0]?.init.method).toBe("PUT");
    expect(sheet().rows).toEqual([
      HEADER,
      contactRow(A),
      [],
      contactRow(changed),
      contactRow(C),
    ]);
  });

  it("rejects a contact whose ID differs from the target, before reading", async () => {
    const { api, repository } = setup();
    const error = await failure(repository.update(A.contact_id, B));
    expect(error.code).toBe("VALIDATION_ERROR");
    expect(error.reason).toBe("CONTACT_ID_MISMATCH");
    expect(api.requests).toHaveLength(0);
  });

  it("rejects an invalid contact before reading", async () => {
    const { api, repository } = setup();
    const error = await failure(
      repository.update(A.contact_id, { ...A, created_at: "yesterday" }),
    );
    expect(error.reason).toBe("INVALID_CONTACT");
    expect(api.requests).toHaveLength(0);
  });

  it("reports a missing contact without writing", async () => {
    const { api, repository } = setup();
    const D = testContact(3);
    const error = await failure(repository.update(D.contact_id, D));
    expect(error.code).toBe("CONTACT_NOT_FOUND");
    expect(error.reason).toBe("CONTACT_NOT_FOUND");
    expect(api.writes()).toHaveLength(0);
  });

  it("refuses to choose between duplicate IDs", async () => {
    const { api, repository } = setup([HEADER, contactRow(A), contactRow(A)]);
    const error = await failure(
      repository.update(A.contact_id, { ...A, name: "Changed" }),
    );
    expect(error.reason).toBe("DUPLICATE_CONTACT_ID");
    expect(api.writes()).toHaveLength(0);
  });

  it("does not write when another row is malformed", async () => {
    const { api, repository } = setup([
      HEADER,
      contactRow(A),
      ["not-a-uuid", "Someone"],
    ]);
    const error = await failure(
      repository.update(A.contact_id, { ...A, name: "Changed" }),
    );
    expect(error.reason).toBe("INVALID_CONTACT_ROW");
    expect(api.writes()).toHaveLength(0);
  });

  it("is not retried after a timeout", async () => {
    const { api, repository } = setup(undefined, {
      override: (r) =>
        r.init.method === "PUT"
          ? Promise.reject(new DOMException("timed out", "TimeoutError"))
          : undefined,
    });
    const error = await failure(
      repository.update(A.contact_id, { ...A, name: "Changed" }),
    );
    expect(error.code).toBe("UPSTREAM_TIMEOUT");
    expect(error.outcomeUnknown).toBe(true);
    expect(api.writes()).toHaveLength(1);
  });
});

describe("isolate repository", () => {
  let account: TestServiceAccount;
  beforeAll(async () => {
    account = await createTestServiceAccount();
  });

  it("is created once per validated configuration and uses only its sheet", () => {
    const config = parseConfig({
      GOOGLE_SERVICE_ACCOUNT_JSON: serviceAccountJson(account),
      GOOGLE_SPREADSHEET_ID: TEST_SPREADSHEET_ID,
      GOOGLE_SHEET_NAME: TEST_SHEET_NAME,
      MCP_BEARER_TOKEN: "a".repeat(40),
    });
    const repository = getIsolateContactRepository(config);
    expect(repository).toBeInstanceOf(GoogleSheetsContactRepository);
    expect(getIsolateContactRepository(config)).toBe(repository);
  });
});
