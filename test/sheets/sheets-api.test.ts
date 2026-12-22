import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ContactRepositoryError } from "../../src/application/contacts/contact-repository";
import type { AccessTokenProvider } from "../../src/google/access-token-provider";
import { GoogleAuthError } from "../../src/google/errors";
import {
  GOOGLE_API_TIMEOUT_MS,
  parseRetryAfter,
  READ_RETRY_BASE_DELAY_MS,
  READ_RETRY_LIMIT,
  SheetsApiClient,
} from "../../src/sheets/sheets-api";
import {
  expectNoConsoleOutput,
  expectNoSecrets,
  jsonResponse,
  mockFetch,
  pendingUntilAborted,
  type RecordedRequest,
  spyOnConsole,
} from "../helpers/google";
import {
  SHEETS_URL,
  TEST_ACCESS_TOKEN,
  TEST_SPREADSHEET_ID,
  testTokenProvider,
} from "../helpers/sheets";

const ROW = ["id", "Ann", "ann@example.com", "", "", "", "t", ""];
/** Text that must never reach an error: Google's error bodies can echo input. */
const UPSTREAM_SECRET = "upstream-body-with-contact-details";

let consoleSpies: ReturnType<typeof spyOnConsole>;
beforeEach(() => {
  consoleSpies = spyOnConsole();
});
afterEach(() => {
  expectNoConsoleOutput(consoleSpies);
});

function client(
  fetch: ReturnType<typeof mockFetch>["fetch"],
  options: {
    timeoutMs?: number;
    readBudgetMs?: number;
    nowMs?: () => number;
    tokenProvider?: AccessTokenProvider;
  } = {},
) {
  const sleep = vi.fn(async (_ms: number) => undefined);
  const tokenProvider = options.tokenProvider ?? testTokenProvider();
  const api = new SheetsApiClient({
    spreadsheetId: TEST_SPREADSHEET_ID,
    tokenProvider,
    fetch,
    sleep,
    ...(options.nowMs === undefined ? {} : { now: options.nowMs }),
    ...(options.timeoutMs === undefined
      ? {}
      : { timeoutMs: options.timeoutMs }),
    ...(options.readBudgetMs === undefined
      ? {}
      : { readBudgetMs: options.readBudgetMs }),
  });
  return { api, sleep, tokenProvider };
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
  expectNoSecrets(error, [TEST_ACCESS_TOKEN, UPSTREAM_SECRET, "Bearer"]);
  return error as ContactRepositoryError;
}

const errorBody = (status: number, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify({ error: { message: UPSTREAM_SECRET } }), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

const sheetsOk = () =>
  jsonResponse(200, { sheets: [{ properties: { title: "Contacts" } }] });

const valuesOk = (...ranges: string[]) =>
  jsonResponse(200, {
    valueRanges: ranges.map((range) => ({ range, values: [["a"]] })),
  });

function expectAuthorized(request: RecordedRequest) {
  expect(request.init.headers).toMatchObject({
    authorization: `Bearer ${TEST_ACCESS_TOKEN}`,
    accept: "application/json",
  });
  expect(request.init.redirect).toBe("manual");
  expect(request.init.signal).toBeInstanceOf(AbortSignal);
}

describe("request construction", () => {
  it("reads worksheet metadata with only the fields it needs", async () => {
    const { fetch, requests } = mockFetch(() =>
      jsonResponse(200, {
        sheets: [
          { properties: { title: "Contacts" } },
          { properties: { title: "Chart", sheetType: "OBJECT" } },
        ],
      }),
    );
    const sheets = await client(fetch).api.getSheets();

    expect(sheets).toEqual([
      { title: "Contacts", sheetType: "GRID" },
      { title: "Chart", sheetType: "OBJECT" },
    ]);
    const [request] = requests as [RecordedRequest];
    const url = new URL(request.url);
    expect(`${url.origin}${url.pathname}`).toBe(SHEETS_URL);
    expect(url.searchParams.get("fields")).toBe(
      "sheets.properties(title,sheetType)",
    );
    expect(request.init.method).toBe("GET");
    expectAuthorized(request);
  });

  it("batch-reads ranges as raw values, never formatted or evaluated", async () => {
    const { fetch, requests } = mockFetch(() =>
      jsonResponse(200, {
        valueRanges: [
          { range: "'My Sheet'!A1:Z1", values: [["contact_id", "name"]] },
          { range: "'My Sheet'!A2:H1000" },
        ],
      }),
    );
    const values = await client(fetch).api.batchGetValues([
      "'My Sheet'!1:1",
      "'My Sheet'!A2:H",
    ]);

    expect(values).toEqual([[["contact_id", "name"]], []]);
    const [request] = requests as [RecordedRequest];
    const url = new URL(request.url);
    expect(url.pathname).toBe(
      `/v4/spreadsheets/${TEST_SPREADSHEET_ID}/values:batchGet`,
    );
    expect(url.searchParams.getAll("ranges")).toEqual([
      "'My Sheet'!1:1",
      "'My Sheet'!A2:H",
    ]);
    expect(url.searchParams.get("majorDimension")).toBe("ROWS");
    expect(url.searchParams.get("valueRenderOption")).toBe("FORMULA");
    expectAuthorized(request);
  });

  it("appends one row of literal values with RAW input, inserting a row", async () => {
    const { fetch, requests } = mockFetch(() => jsonResponse(200, {}));
    await client(fetch).api.appendRow("'My Sheet'!A:H", ROW);

    const [request] = requests as [RecordedRequest];
    const url = new URL(request.url);
    expect(url.pathname).toBe(
      `/v4/spreadsheets/${TEST_SPREADSHEET_ID}/values/'My%20Sheet'!A%3AH:append`,
    );
    expect(url.searchParams.get("valueInputOption")).toBe("RAW");
    expect(url.searchParams.get("insertDataOption")).toBe("INSERT_ROWS");
    expect(request.init.method).toBe("POST");
    expect(request.init.headers).toMatchObject({
      "content-type": "application/json",
    });
    expect(JSON.parse(String(request.init.body))).toEqual({
      majorDimension: "ROWS",
      values: [ROW],
    });
    expectAuthorized(request);
  });

  it("updates exactly the given row range with RAW input", async () => {
    const { fetch, requests } = mockFetch(() => jsonResponse(200, {}));
    await client(fetch).api.updateRow("'Contacts'!A7:H7", ROW);

    const [request] = requests as [RecordedRequest];
    const url = new URL(request.url);
    expect(url.pathname).toBe(
      `/v4/spreadsheets/${TEST_SPREADSHEET_ID}/values/'Contacts'!A7%3AH7`,
    );
    expect([...url.searchParams]).toEqual([["valueInputOption", "RAW"]]);
    expect(request.init.method).toBe("PUT");
    expect(JSON.parse(String(request.init.body))).toEqual({
      range: "'Contacts'!A7:H7",
      majorDimension: "ROWS",
      values: [ROW],
    });
    expectAuthorized(request);
  });

  it("uses the approved 10-second timeout and two read retries", () => {
    expect(GOOGLE_API_TIMEOUT_MS).toBe(10_000);
    expect(READ_RETRY_LIMIT).toBe(2);
  });
});

describe("response validation", () => {
  it.each([
    ["not JSON", new Response("<html>", { status: 200 })],
    ["the wrong shape", jsonResponse(200, { valueRanges: "x" })],
    ["a missing range", jsonResponse(200, { valueRanges: [] })],
    [
      "a range starting at another row",
      jsonResponse(200, { valueRanges: [{ range: "'S'!A3:H9", values: [] }] }),
    ],
    [
      "a non-cell value",
      jsonResponse(200, {
        valueRanges: [{ range: "'S'!A2:H9", values: [[{ x: 1 }]] }],
      }),
    ],
  ])(
    "rejects a values response that is %s, without retrying",
    async (_, response) => {
      const { fetch, requests } = mockFetch(() => response);
      const error = await failure(
        client(fetch).api.batchGetValues(["'S'!A2:H"]),
      );
      expect(error.reason).toBe("INVALID_RESPONSE");
      expect(error.code).toBe("UPSTREAM_UNAVAILABLE");
      expect(requests).toHaveLength(1);
    },
  );
});

describe("upstream failures", () => {
  it.each([
    [400, "REQUEST_REJECTED", "INTERNAL_ERROR"],
    [401, "ACCESS_DENIED", "CONFIGURATION_ERROR"],
    [403, "ACCESS_DENIED", "CONFIGURATION_ERROR"],
    [404, "SPREADSHEET_NOT_FOUND", "SHEET_NOT_FOUND"],
    [409, "REQUEST_REJECTED", "INTERNAL_ERROR"],
    [501, "SERVER_ERROR", "UPSTREAM_UNAVAILABLE"],
    [302, "SERVER_ERROR", "UPSTREAM_UNAVAILABLE"],
  ])(
    "maps HTTP %i to %s and does not retry the read",
    async (status, reason, code) => {
      const { fetch, requests } = mockFetch(() => errorBody(status));
      const { api, sleep } = client(fetch);
      const error = await failure(api.getSheets());
      expect(error.reason).toBe(reason);
      expect(error.code).toBe(code);
      expect(error.status).toBe(status);
      expect(error.outcomeUnknown).toBe(false);
      expect(requests).toHaveLength(1);
      expect(sleep).not.toHaveBeenCalled();
    },
  );

  it("reports a token failure without sending a request", async () => {
    const { fetch, requests } = mockFetch(sheetsOk);
    const tokenProvider = {
      getAccessToken: vi.fn(async () => {
        throw new GoogleAuthError("TOKEN_REQUEST_TIMEOUT");
      }),
    };
    const api = new SheetsApiClient({
      spreadsheetId: TEST_SPREADSHEET_ID,
      tokenProvider,
      fetch,
    });
    const read = await failure(api.getSheets());
    expect(read.reason).toBe("AUTHENTICATION_FAILED");
    expect(read.code).toBe("UPSTREAM_TIMEOUT");
    expect(read.cause).toBeInstanceOf(GoogleAuthError);

    const write = await failure(api.appendRow("'S'!A:H", ROW));
    expect(write.reason).toBe("AUTHENTICATION_FAILED");
    expect(write.outcomeUnknown).toBe(false);
    expect(requests).toHaveLength(0);
    expect(tokenProvider.getAccessToken).toHaveBeenCalledTimes(2);
  });
});

describe("read retries", () => {
  it.each([429, 500, 502, 503, 504])(
    "retries HTTP %i and succeeds",
    async (status) => {
      const { fetch, requests } = mockFetch(() => errorBody(status), sheetsOk);
      const { api, sleep } = client(fetch);
      await expect(api.getSheets()).resolves.toHaveLength(1);
      expect(requests).toHaveLength(2);
      expect(sleep).toHaveBeenCalledWith(READ_RETRY_BASE_DELAY_MS);
    },
  );

  it("retries a network failure", async () => {
    const { fetch, requests } = mockFetch(
      () => {
        throw new TypeError("Network connection lost.");
      },
      () => valuesOk("'S'!A2:H5"),
    );
    await expect(
      client(fetch).api.batchGetValues(["'S'!A2:H"]),
    ).resolves.toEqual([[["a"]]]);
    expect(requests).toHaveLength(2);
  });

  it("stops after two retries, with growing delays", async () => {
    const { fetch, requests } = mockFetch(() => errorBody(503));
    const { api, sleep } = client(fetch);
    const error = await failure(api.getSheets());
    expect(error.reason).toBe("SERVER_ERROR");
    expect(error.code).toBe("UPSTREAM_UNAVAILABLE");
    expect(requests).toHaveLength(1 + READ_RETRY_LIMIT);
    expect(sleep.mock.calls).toEqual([
      [READ_RETRY_BASE_DELAY_MS],
      [READ_RETRY_BASE_DELAY_MS * 2],
    ]);
  });

  it("waits for a valid Retry-After that fits the budget", async () => {
    const { fetch } = mockFetch(
      () => errorBody(429, { "retry-after": "2" }),
      sheetsOk,
    );
    const { api, sleep } = client(fetch);
    await api.getSheets();
    expect(sleep).toHaveBeenCalledWith(2000);
  });

  it("returns a rate-limit error when Retry-After exceeds the budget", async () => {
    const { fetch, requests } = mockFetch(
      () => errorBody(429, { "retry-after": "30" }),
      sheetsOk,
    );
    const { api, sleep } = client(fetch);
    const error = await failure(api.getSheets());
    expect(error.code).toBe("UPSTREAM_RATE_LIMITED");
    expect(error.status).toBe(429);
    expect(requests).toHaveLength(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("ignores an invalid Retry-After and backs off instead", async () => {
    const { fetch } = mockFetch(
      () => errorBody(503, { "retry-after": "soon" }),
      sheetsOk,
    );
    const { api, sleep } = client(fetch);
    await api.getSheets();
    expect(sleep).toHaveBeenCalledWith(READ_RETRY_BASE_DELAY_MS);
  });

  it("does not start a retry that would end after the read budget", async () => {
    let clock = 0;
    const { fetch, requests } = mockFetch(() => {
      clock += 9_900;
      return errorBody(503);
    }, sheetsOk);
    const { api, sleep } = client(fetch, { nowMs: () => clock });
    const error = await failure(api.getSheets());
    expect(error.reason).toBe("SERVER_ERROR");
    expect(requests).toHaveLength(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("times out each attempt and retries within the budget", async () => {
    const { fetch, requests } = mockFetch(pendingUntilAborted);
    const { api } = client(fetch, { timeoutMs: 20, readBudgetMs: 5_000 });
    const error = await failure(api.getSheets());
    expect(error.reason).toBe("REQUEST_TIMEOUT");
    expect(error.code).toBe("UPSTREAM_TIMEOUT");
    expect(requests).toHaveLength(1 + READ_RETRY_LIMIT);
  });

  it("caps an attempt's timeout at the remaining budget", async () => {
    const { fetch, requests } = mockFetch(pendingUntilAborted);
    const started = Date.now();
    const { api } = client(fetch, { timeoutMs: 10_000, readBudgetMs: 30 });
    const error = await failure(api.getSheets());
    expect(error.reason).toBe("REQUEST_TIMEOUT");
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(requests.length).toBeGreaterThanOrEqual(1);
  });
});

describe("access-token time", () => {
  /** A token provider that answers after `ms`, or never. */
  function slowTokenProvider(ms: number | "never"): AccessTokenProvider {
    return {
      getAccessToken: () =>
        new Promise((resolve) => {
          if (ms !== "never") {
            setTimeout(() => resolve(TEST_ACCESS_TOKEN), ms);
          }
        }),
    };
  }

  it("counts a slow token refresh against the read budget", async () => {
    const { fetch, requests } = mockFetch(pendingUntilAborted);
    const { api } = client(fetch, {
      readBudgetMs: 300,
      tokenProvider: slowTokenProvider(200),
    });
    const started = Date.now();
    const error = await failure(api.getSheets());
    const elapsedMs = Date.now() - started;

    expect(error.reason).toBe("REQUEST_TIMEOUT");
    expect(requests).toHaveLength(1);
    // The whole read, token included, ends at the 300 ms budget. Giving the
    // fetch the budget left before the token arrived would take about 500 ms.
    expect(elapsedMs).toBeGreaterThanOrEqual(250);
    expect(elapsedMs).toBeLessThan(450);
  });

  it("times out a read whose token outlasts the budget, sending nothing", async () => {
    const { fetch, requests } = mockFetch(() => jsonResponse(200, {}));
    const { api } = client(fetch, {
      readBudgetMs: 100,
      tokenProvider: slowTokenProvider("never"),
    });
    const started = Date.now();
    const error = await failure(api.getSheets());

    expect(error.reason).toBe("REQUEST_TIMEOUT");
    expect(error.code).toBe("UPSTREAM_TIMEOUT");
    expect(requests).toHaveLength(0);
    expect(Date.now() - started).toBeLessThan(400);
  });

  it("counts token time against a write's timeout, and reports it as not applied", async () => {
    const { fetch, requests } = mockFetch(() => jsonResponse(200, {}));
    const { api } = client(fetch, {
      timeoutMs: 100,
      tokenProvider: slowTokenProvider("never"),
    });
    const error = await failure(api.appendRow("'S'!A:H", ROW));

    expect(error.reason).toBe("REQUEST_TIMEOUT");
    expect(error.outcomeUnknown).toBe(false);
    expect(requests).toHaveLength(0);
  });

  it("gives a write's request only the time the token left", async () => {
    const { fetch, requests } = mockFetch(pendingUntilAborted);
    const { api } = client(fetch, {
      timeoutMs: 300,
      tokenProvider: slowTokenProvider(200),
    });
    const started = Date.now();
    const error = await failure(api.updateRow("'S'!A2:H2", ROW));
    const elapsedMs = Date.now() - started;

    expect(error.reason).toBe("REQUEST_TIMEOUT");
    expect(error.outcomeUnknown).toBe(true);
    expect(requests).toHaveLength(1);
    expect(elapsedMs).toBeLessThan(450);
  });
});

describe("writes", () => {
  const writes = [
    ["append", (api: SheetsApiClient) => api.appendRow("'S'!A:H", ROW)],
    ["update", (api: SheetsApiClient) => api.updateRow("'S'!A2:H2", ROW)],
  ] as const;

  describe.each(writes)("%s", (_, write) => {
    it("succeeds once on HTTP 200", async () => {
      const { fetch, requests } = mockFetch(() => jsonResponse(200, {}));
      await expect(write(client(fetch).api)).resolves.toBeUndefined();
      expect(requests).toHaveLength(1);
    });

    it.each([500, 502, 503, 504, 302])(
      "reports HTTP %i as an unknown outcome and does not retry",
      async (status) => {
        const { fetch, requests } = mockFetch(
          () => errorBody(status),
          () => jsonResponse(200, {}),
        );
        const { api, sleep } = client(fetch);
        const error = await failure(write(api));
        expect(error.outcomeUnknown).toBe(true);
        expect(error.code).toBe("UPSTREAM_UNAVAILABLE");
        expect(requests).toHaveLength(1);
        expect(sleep).not.toHaveBeenCalled();
      },
    );

    it("reports a timeout as an unknown outcome and does not retry", async () => {
      const { fetch, requests } = mockFetch(pendingUntilAborted);
      const error = await failure(write(client(fetch, { timeoutMs: 20 }).api));
      expect(error.reason).toBe("REQUEST_TIMEOUT");
      expect(error.code).toBe("UPSTREAM_TIMEOUT");
      expect(error.outcomeUnknown).toBe(true);
      expect(requests).toHaveLength(1);
    });

    it("reports a lost connection as an unknown outcome and does not retry", async () => {
      const { fetch, requests } = mockFetch(() => {
        throw new TypeError("Network connection lost.");
      });
      const error = await failure(write(client(fetch).api));
      expect(error.reason).toBe("NETWORK_ERROR");
      expect(error.outcomeUnknown).toBe(true);
      expect(requests).toHaveLength(1);
    });

    it.each([
      [429, "UPSTREAM_RATE_LIMITED"],
      [400, "INTERNAL_ERROR"],
      [403, "CONFIGURATION_ERROR"],
      [404, "SHEET_NOT_FOUND"],
    ])(
      "reports HTTP %i as a definite failure and does not retry",
      async (status, code) => {
        const { fetch, requests } = mockFetch(
          () => errorBody(status, { "retry-after": "0" }),
          () => jsonResponse(200, {}),
        );
        const error = await failure(write(client(fetch).api));
        expect(error.code).toBe(code);
        expect(error.outcomeUnknown).toBe(false);
        expect(requests).toHaveLength(1);
      },
    );
  });
});

describe("Retry-After parsing", () => {
  const now = Date.parse("2026-12-22T12:00:00Z");
  it.each([
    ["0", 0],
    ["3", 3000],
    [" 10 ", 10_000],
    ["Tue, 22 Dec 2026 12:00:05 GMT", 5000],
    ["Tue, 22 Dec 2026 11:59:00 GMT", 0],
  ])("reads %j as %i ms", (value, ms) => {
    expect(parseRetryAfter(value, now)).toBe(ms);
  });

  it.each([null, "", "-1", "1.5", "soon", "2026-12-22"])(
    "rejects %j",
    (value) => {
      expect(parseRetryAfter(value, now)).toBeUndefined();
    },
  );
});
