/**
 * Exchanges a signed service-account assertion for a Google access token.
 *
 * One request with `fetch`, a fixed endpoint, no redirects and a time limit.
 * There is no retry here: callers that retry (such as the Sheets adapter's
 * bounded read-retry policy) would otherwise multiply attempts. A failure is
 * reported as `GoogleAuthError` carrying only fixed, safe details.
 *
 * The result holds plain values only, and the response body is fully read
 * here, so the result can be shared with other requests in the isolate.
 */
import {
  GoogleAuthError,
  KNOWN_OAUTH_ERRORS,
  type OAuthErrorName,
} from "./errors";
import { GOOGLE_TOKEN_URL } from "./service-account-jwt";

/** Approved Google API timeout (operational limits, section 4). */
export const TOKEN_REQUEST_TIMEOUT_MS = 10_000;

/** Upper bound on an accepted `expires_in`. Google issues one hour. */
const MAX_EXPIRES_IN_SECONDS = 24 * 60 * 60;

const JWT_BEARER_GRANT = "urn:ietf:params:oauth:grant-type:jwt-bearer";

export type FetchFn = (input: string, init: RequestInit) => Promise<Response>;

export interface AccessToken {
  readonly token: string;
  /** Expiry in milliseconds since the epoch. */
  readonly expiresAtMs: number;
}

export interface ExchangeOptions {
  readonly fetch: FetchFn;
  /** Time the request is sent, in ms; expiry counts from here. */
  readonly requestedAtMs: number;
  readonly timeoutMs?: number;
}

export async function exchangeAssertion(
  assertion: string,
  options: ExchangeOptions,
): Promise<AccessToken> {
  const timeoutMs = options.timeoutMs ?? TOKEN_REQUEST_TIMEOUT_MS;
  const body = new URLSearchParams({ grant_type: JWT_BEARER_GRANT, assertion });

  let response: Response;
  let parsed: unknown;
  try {
    response = await options.fetch(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: body.toString(),
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    parsed = await readJson(response);
  } catch (error) {
    throw isTimeout(error)
      ? new GoogleAuthError("TOKEN_REQUEST_TIMEOUT")
      : new GoogleAuthError("TOKEN_ENDPOINT_UNREACHABLE");
  }

  if (response.status !== 200) {
    throw errorForStatus(response.status, parsed);
  }
  return parseTokenResponse(parsed, options.requestedAtMs);
}

/** Reads the body as JSON; `undefined` if it is not JSON. */
async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function isTimeout(error: unknown): boolean {
  return (
    error instanceof DOMException &&
    (error.name === "TimeoutError" || error.name === "AbortError")
  );
}

function errorForStatus(status: number, body: unknown): GoogleAuthError {
  if (status === 429) {
    return new GoogleAuthError("TOKEN_REQUEST_RATE_LIMITED", { status });
  }
  if (status >= 400 && status < 500) {
    const oauthError = knownOAuthError(body);
    return new GoogleAuthError(
      "TOKEN_REQUEST_REJECTED",
      oauthError === undefined ? { status } : { status, oauthError },
    );
  }
  // 5xx, a redirect (not followed) or any other unexpected status.
  return new GoogleAuthError("TOKEN_ENDPOINT_ERROR", { status });
}

function knownOAuthError(body: unknown): OAuthErrorName | undefined {
  if (typeof body !== "object" || body === null) {
    return undefined;
  }
  const name = (body as Readonly<Record<string, unknown>>)["error"];
  return KNOWN_OAUTH_ERRORS.find((known) => known === name);
}

function parseTokenResponse(body: unknown, requestedAtMs: number): AccessToken {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new GoogleAuthError("INVALID_TOKEN_RESPONSE", { status: 200 });
  }
  const fields = body as Readonly<Record<string, unknown>>;
  const token = fields["access_token"];
  const tokenType = fields["token_type"];
  const expiresIn = fields["expires_in"];

  if (
    typeof token !== "string" ||
    token.length === 0 ||
    /\s/.test(token) ||
    typeof tokenType !== "string" ||
    tokenType.toLowerCase() !== "bearer" ||
    typeof expiresIn !== "number" ||
    !Number.isInteger(expiresIn) ||
    expiresIn <= 0 ||
    expiresIn > MAX_EXPIRES_IN_SECONDS
  ) {
    throw new GoogleAuthError("INVALID_TOKEN_RESPONSE", { status: 200 });
  }

  // Counting from when the request was sent errs on the side of expiring early.
  return { token, expiresAtMs: requestedAtMs + expiresIn * 1000 };
}
