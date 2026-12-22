/**
 * A minimal Google Sheets API v4 client, using `fetch` only (ADR-005).
 *
 * It offers exactly the four calls the contact repository needs: worksheet
 * metadata, a values batch read, a one-row append and a one-row update. No
 * other Sheets or Drive operation is reachable through it.
 *
 * Time limits and retries (operational limits, section 4):
 * - Every request has an explicit time limit, 10 seconds by default, which
 *   includes obtaining its access token.
 * - A read (metadata or values) is retried at most twice after the first
 *   attempt, and only for a network failure, a timeout, HTTP 429, 500, 502,
 *   503 or 504. Retries stay within one budget for the whole read, by
 *   default the same 10 seconds. A valid `Retry-After` is honoured when it
 *   fits in the budget; when it does not, the rate-limit error is returned.
 * - A write (append or update) is sent once and never retried. A failure
 *   after the request may have reached Google is reported with
 *   `outcomeUnknown: true`, so that a coordinator can reconcile it.
 *
 * Failures are reported as `ContactRepositoryError` with fixed messages.
 * Google's response bodies are never read on failure, and the access token
 * is never included in an error.
 */
import {
  ContactRepositoryError,
  type ContactRepositoryErrorReason,
} from "../application/contacts/contact-repository";
import type { AccessTokenProvider } from "../google/access-token-provider";
import { GoogleAuthError } from "../google/errors";
import type { FetchFn } from "../google/token-exchange";
import type { CellValue } from "./worksheet-contract";

/** Fixed in code, never configured. */
export const SHEETS_API_BASE_URL =
  "https://sheets.googleapis.com/v4/spreadsheets";

/** Approved Google API timeout (operational limits, section 4). */
export const GOOGLE_API_TIMEOUT_MS = 10_000;

/** Retries after the first attempt of a read. */
export const READ_RETRY_LIMIT = 2;

/** First retry delay when Google gives no `Retry-After`; doubles each time. */
export const READ_RETRY_BASE_DELAY_MS = 250;

const RETRYABLE_STATUSES: ReadonlySet<number> = new Set([
  429, 500, 502, 503, 504,
]);

export interface SheetsApiClientOptions {
  readonly spreadsheetId: string;
  readonly tokenProvider: AccessTokenProvider;
  /** Defaults to the global `fetch`. */
  readonly fetch?: FetchFn;
  /** Clock in milliseconds. Defaults to `Date.now`. */
  readonly now?: () => number;
  /** Waits between read retries. Defaults to `setTimeout`. */
  readonly sleep?: (ms: number) => Promise<void>;
  /** Time limit for one request, including obtaining its access token. */
  readonly timeoutMs?: number;
  /** Time limit for a read including its retries and access tokens. */
  readonly readBudgetMs?: number;
}

export interface SheetProperties {
  readonly title: string;
  readonly sheetType: string;
}

type Attempt =
  | { readonly ok: true; readonly body: unknown }
  | {
      readonly ok: false;
      readonly error: ContactRepositoryError;
      readonly retryable: boolean;
      readonly retryAfterMs?: number | undefined;
    };

export class SheetsApiClient {
  readonly #spreadsheetUrl: string;
  readonly #tokenProvider: AccessTokenProvider;
  readonly #fetch: FetchFn;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #timeoutMs: number;
  readonly #readBudgetMs: number;

  constructor(options: SheetsApiClientOptions) {
    this.#spreadsheetUrl = `${SHEETS_API_BASE_URL}/${encodeURIComponent(options.spreadsheetId)}`;
    this.#tokenProvider = options.tokenProvider;
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.#now = options.now ?? Date.now;
    this.#sleep =
      options.sleep ??
      ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.#timeoutMs = options.timeoutMs ?? GOOGLE_API_TIMEOUT_MS;
    this.#readBudgetMs = options.readBudgetMs ?? GOOGLE_API_TIMEOUT_MS;
  }

  /** Title and type of every sheet in the spreadsheet. */
  async getSheets(): Promise<SheetProperties[]> {
    const params = new URLSearchParams({
      fields: "sheets.properties(title,sheetType)",
    });
    const body = await this.#read(`${this.#spreadsheetUrl}?${params}`);
    return parseSheets(body);
  }

  /**
   * Reads several ranges in one request, as rows of raw cell values:
   * strings as stored, numbers and booleans unformatted, formulas as their
   * text rather than their result. A range without data is `[]`.
   */
  async batchGetValues(ranges: readonly string[]): Promise<CellValue[][][]> {
    const params = new URLSearchParams();
    for (const range of ranges) {
      params.append("ranges", range);
    }
    params.set("majorDimension", "ROWS");
    params.set("valueRenderOption", "FORMULA");
    const body = await this.#read(
      `${this.#spreadsheetUrl}/values:batchGet?${params}`,
    );
    return parseValueRanges(body, ranges);
  }

  /**
   * Appends one row after the table in `range`, inserting a new row so no
   * existing cell is overwritten. Values are written as literal strings.
   */
  async appendRow(range: string, row: readonly string[]): Promise<void> {
    const params = new URLSearchParams({
      valueInputOption: "RAW",
      insertDataOption: "INSERT_ROWS",
    });
    await this.#write(
      `${this.#spreadsheetUrl}/values/${encodeURIComponent(range)}:append?${params}`,
      "POST",
      { majorDimension: "ROWS", values: [row] },
    );
  }

  /** Overwrites `range` (one row) with literal string values. */
  async updateRow(range: string, row: readonly string[]): Promise<void> {
    const params = new URLSearchParams({ valueInputOption: "RAW" });
    await this.#write(
      `${this.#spreadsheetUrl}/values/${encodeURIComponent(range)}?${params}`,
      "PUT",
      { range, majorDimension: "ROWS", values: [row] },
    );
  }

  async #read(url: string): Promise<unknown> {
    const deadlineMs = this.#now() + this.#readBudgetMs;
    for (let retries = 0; ; retries++) {
      const nowMs = this.#now();
      if (deadlineMs - nowMs <= 0) {
        throw new ContactRepositoryError("REQUEST_TIMEOUT");
      }
      const attempt = await this.#attempt(
        url,
        { method: "GET" },
        Math.min(nowMs + this.#timeoutMs, deadlineMs),
        "read",
      );
      if (attempt.ok) {
        return attempt.body;
      }
      if (!attempt.retryable || retries >= READ_RETRY_LIMIT) {
        throw attempt.error;
      }
      const delayMs =
        attempt.retryAfterMs ?? READ_RETRY_BASE_DELAY_MS * 2 ** retries;
      if (this.#now() + delayMs >= deadlineMs) {
        throw attempt.error;
      }
      await this.#sleep(delayMs);
    }
  }

  async #write(url: string, method: string, payload: unknown): Promise<void> {
    const attempt = await this.#attempt(
      url,
      {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      },
      this.#now() + this.#timeoutMs,
      "write",
    );
    if (!attempt.ok) {
      throw attempt.error;
    }
  }

  /**
   * One request. `deadlineMs` is absolute and covers obtaining the access
   * token as well as the request, so a slow token refresh cannot extend it.
   */
  async #attempt(
    url: string,
    init: RequestInit,
    deadlineMs: number,
    kind: "read" | "write",
  ): Promise<Attempt> {
    const isRead = kind === "read";

    // Until the request is sent, a write is definitely not applied, and a
    // read whose deadline has passed has no time left to retry.
    let token: string;
    try {
      token = await withTimeout(
        this.#tokenProvider.getAccessToken(),
        deadlineMs - this.#now(),
      );
    } catch (error) {
      if (error === DEADLINE_PASSED) {
        return failure("REQUEST_TIMEOUT", { retryable: false });
      }
      return {
        ok: false,
        retryable: false,
        error: new ContactRepositoryError("AUTHENTICATION_FAILED", {
          code:
            error instanceof GoogleAuthError ? error.code : "INTERNAL_ERROR",
          cause: error,
        }),
      };
    }

    const remainingMs = deadlineMs - this.#now();
    if (remainingMs <= 0) {
      return failure("REQUEST_TIMEOUT", { retryable: false });
    }

    let response: Response;
    try {
      response = await this.#fetch(url, {
        ...init,
        headers: {
          ...(init.headers as Record<string, string> | undefined),
          accept: "application/json",
          authorization: `Bearer ${token}`,
        },
        redirect: "manual",
        signal: AbortSignal.timeout(remainingMs),
      });
    } catch (error) {
      // The request may have reached Google before the failure.
      return failure(isTimeout(error) ? "REQUEST_TIMEOUT" : "NETWORK_ERROR", {
        retryable: isRead,
        outcomeUnknown: !isRead,
      });
    }

    const { status } = response;
    if (status >= 200 && status < 300) {
      if (!isRead) {
        // HTTP 2xx means Google applied the write; its body is not needed.
        await discardBody(response);
        return { ok: true, body: undefined };
      }
      let text: string;
      try {
        text = await response.text();
      } catch (error) {
        return failure(isTimeout(error) ? "REQUEST_TIMEOUT" : "NETWORK_ERROR", {
          retryable: true,
        });
      }
      try {
        return { ok: true, body: JSON.parse(text) };
      } catch {
        return failure("INVALID_RESPONSE", { status, retryable: false });
      }
    }

    // Google's error body can echo request details; it is never read.
    const retryAfterMs = parseRetryAfter(
      response.headers.get("retry-after"),
      this.#now(),
    );
    await discardBody(response);
    const reason = reasonForStatus(status);
    return failure(reason, {
      status,
      retryable: isRead && RETRYABLE_STATUSES.has(status),
      retryAfterMs,
      // A 5xx or unexpected answer does not say whether the write was applied.
      outcomeUnknown: !isRead && reason === "SERVER_ERROR",
    });
  }
}

function failure(
  reason: ContactRepositoryErrorReason,
  options: {
    status?: number;
    retryable: boolean;
    retryAfterMs?: number | undefined;
    outcomeUnknown?: boolean;
  },
): Attempt {
  return {
    ok: false,
    retryable: options.retryable,
    retryAfterMs: options.retryAfterMs,
    error: new ContactRepositoryError(reason, {
      ...(options.status === undefined ? {} : { status: options.status }),
      outcomeUnknown: options.outcomeUnknown ?? false,
    }),
  };
}

function reasonForStatus(status: number): ContactRepositoryErrorReason {
  if (status === 401 || status === 403) {
    return "ACCESS_DENIED";
  }
  if (status === 404) {
    return "SPREADSHEET_NOT_FOUND";
  }
  if (status === 429) {
    return "RATE_LIMITED";
  }
  if (status >= 400 && status < 500) {
    return "REQUEST_REJECTED";
  }
  // 5xx, a redirect (not followed) or any other unexpected status.
  return "SERVER_ERROR";
}

const DEADLINE_PASSED = Symbol("deadline passed");

/**
 * Settles like `promise`, or rejects with `DEADLINE_PASSED` after `ms`. An
 * abandoned `promise` keeps running; its eventual failure is ignored here.
 */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  promise.catch(() => undefined);
  if (ms <= 0) {
    return Promise.reject(DEADLINE_PASSED);
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(DEADLINE_PASSED), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Nothing to release.
  }
}

function isTimeout(error: unknown): boolean {
  return (
    error instanceof DOMException &&
    (error.name === "TimeoutError" || error.name === "AbortError")
  );
}

/**
 * Milliseconds to wait from a `Retry-After` header: delay-seconds or an
 * HTTP date (RFC 9110, section 10.2.3). `undefined` if absent or invalid.
 */
export function parseRetryAfter(
  value: string | null,
  nowMs: number,
): number | undefined {
  if (value === null) {
    return undefined;
  }
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed) * 1000;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isNaN(dateMs) || !/[A-Za-z]/.test(trimmed)) {
    return undefined;
  }
  return Math.max(0, dateMs - nowMs);
}

function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidResponse(): ContactRepositoryError {
  return new ContactRepositoryError("INVALID_RESPONSE", { status: 200 });
}

function parseSheets(body: unknown): SheetProperties[] {
  if (!isObject(body)) {
    throw invalidResponse();
  }
  const sheets = body["sheets"] ?? [];
  if (!Array.isArray(sheets)) {
    throw invalidResponse();
  }
  return sheets.map((sheet: unknown) => {
    const properties = isObject(sheet) ? sheet["properties"] : undefined;
    if (!isObject(properties) || typeof properties["title"] !== "string") {
      throw invalidResponse();
    }
    const sheetType = properties["sheetType"];
    return {
      title: properties["title"],
      // The API leaves out a field holding its default value, GRID.
      sheetType: typeof sheetType === "string" ? sheetType : "GRID",
    };
  });
}

function parseValueRanges(
  body: unknown,
  requested: readonly string[],
): CellValue[][][] {
  if (!isObject(body) || !Array.isArray(body["valueRanges"])) {
    throw invalidResponse();
  }
  const valueRanges: unknown[] = body["valueRanges"];
  if (valueRanges.length !== requested.length) {
    throw invalidResponse();
  }
  return valueRanges.map((valueRange, index) => {
    if (
      !isObject(valueRange) ||
      !startsAtRequestedCell(valueRange["range"], requested[index] ?? "")
    ) {
      throw invalidResponse();
    }
    const values = valueRange["values"] ?? [];
    if (!Array.isArray(values)) {
      throw invalidResponse();
    }
    return values.map((row: unknown) => {
      if (!Array.isArray(row) || !row.every(isCellValue)) {
        throw invalidResponse();
      }
      return row;
    });
  });
}

/**
 * Row numbers are counted from the start of the requested range, so a
 * range that starts at a cell (such as `A2`) must come back starting at
 * that cell. Ranges given as whole rows (`1:1`) are not checked.
 */
function startsAtRequestedCell(returned: unknown, requested: string): boolean {
  const requestedStart = startCell(requested);
  if (!/^[A-Z]+\d+$/.test(requestedStart)) {
    return true;
  }
  return (
    typeof returned === "string" &&
    startCell(returned).toUpperCase() === requestedStart
  );
}

function startCell(range: string): string {
  return range.slice(range.lastIndexOf("!") + 1).split(":")[0] ?? "";
}

function isCellValue(value: unknown): value is CellValue {
  return (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  );
}
