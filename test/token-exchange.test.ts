import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GoogleAuthError } from "../src/google/errors";
import {
  exchangeAssertion,
  TOKEN_REQUEST_TIMEOUT_MS,
} from "../src/google/token-exchange";
import {
  expectNoConsoleOutput,
  expectNoSecrets,
  jsonResponse,
  mockFetch,
  pendingUntilAborted,
  spyOnConsole,
  tokenResponse,
} from "./helpers/google";

const ASSERTION =
  "eyJhbGciOiJSUzI1NiJ9.eyJpc3MiOiJ0ZXN0In0.c2lnbmF0dXJlLXNlY3JldA";
const ACCESS_TOKEN = "ya29.test-access-token-secret";
const REQUESTED_AT_MS = 1_800_000_000_000;

let consoleSpies: ReturnType<typeof spyOnConsole>;
beforeEach(() => {
  consoleSpies = spyOnConsole();
});
afterEach(() => {
  expectNoConsoleOutput(consoleSpies);
});

async function exchangeError(
  fetch: ReturnType<typeof mockFetch>["fetch"],
  timeoutMs?: number,
): Promise<GoogleAuthError> {
  const error = await exchangeAssertion(ASSERTION, {
    fetch,
    requestedAtMs: REQUESTED_AT_MS,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  }).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(GoogleAuthError);
  expectNoSecrets(error, [ASSERTION, ACCESS_TOKEN, "c2lnbmF0dXJlLXNlY3JldA"]);
  return error as GoogleAuthError;
}

describe("token exchange request", () => {
  it("POSTs the assertion as a JWT-bearer grant to Google's token endpoint", async () => {
    const { fetch, requests } = mockFetch(() => tokenResponse(ACCESS_TOKEN));

    await exchangeAssertion(ASSERTION, {
      fetch,
      requestedAtMs: REQUESTED_AT_MS,
    });

    expect(requests).toHaveLength(1);
    const [{ url, init }] = requests as [(typeof requests)[number]];
    expect(url).toBe("https://oauth2.googleapis.com/token");
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({
      "content-type": "application/x-www-form-urlencoded",
    });
    expect(init.redirect).toBe("manual");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    const form = new URLSearchParams(String(init.body));
    expect([...form.keys()].sort()).toEqual(["assertion", "grant_type"]);
    expect(form.get("grant_type")).toBe(
      "urn:ietf:params:oauth:grant-type:jwt-bearer",
    );
    expect(form.get("assertion")).toBe(ASSERTION);
  });

  it("uses the approved 10-second Google API timeout by default", () => {
    expect(TOKEN_REQUEST_TIMEOUT_MS).toBe(10_000);
  });
});

describe("token exchange response", () => {
  it("returns the access token and its expiry, counted from the request time", async () => {
    const { fetch } = mockFetch(() => tokenResponse(ACCESS_TOKEN, 3599));

    const token = await exchangeAssertion(ASSERTION, {
      fetch,
      requestedAtMs: REQUESTED_AT_MS,
    });

    expect(token).toEqual({
      token: ACCESS_TOKEN,
      expiresAtMs: REQUESTED_AT_MS + 3_599_000,
    });
  });

  it("accepts a lower-case token_type", async () => {
    const { fetch } = mockFetch(() =>
      jsonResponse(200, {
        access_token: ACCESS_TOKEN,
        expires_in: 3599,
        token_type: "bearer",
      }),
    );

    const token = await exchangeAssertion(ASSERTION, {
      fetch,
      requestedAtMs: REQUESTED_AT_MS,
    });

    expect(token.token).toBe(ACCESS_TOKEN);
  });

  const valid = {
    access_token: ACCESS_TOKEN,
    expires_in: 3599,
    token_type: "Bearer",
  };
  it.each<[string, unknown]>([
    ["is not JSON", `{"access_token":"${ACCESS_TOKEN}"`],
    ["is a JSON array", [valid]],
    ["is JSON null", "null"],
    ["has no access_token", { ...valid, access_token: undefined }],
    ["has an empty access_token", { ...valid, access_token: "" }],
    ["has a non-string access_token", { ...valid, access_token: 123 }],
    [
      "has whitespace in access_token",
      { ...valid, access_token: `${ACCESS_TOKEN} x` },
    ],
    ["has no token_type", { ...valid, token_type: undefined }],
    ["has a non-bearer token_type", { ...valid, token_type: "MAC" }],
    ["has no expires_in", { ...valid, expires_in: undefined }],
    ["has a string expires_in", { ...valid, expires_in: "3599" }],
    ["has a zero expires_in", { ...valid, expires_in: 0 }],
    ["has a negative expires_in", { ...valid, expires_in: -1 }],
    ["has a fractional expires_in", { ...valid, expires_in: 3599.5 }],
    ["has an implausibly long expires_in", { ...valid, expires_in: 86_401 }],
  ])("rejects a 200 response that %s", async (_, body) => {
    const { fetch } = mockFetch(() => jsonResponse(200, body));

    const error = await exchangeError(fetch);

    expect(error).toMatchObject({
      code: "UPSTREAM_UNAVAILABLE",
      reason: "INVALID_TOKEN_RESPONSE",
      status: 200,
    });
  });
});

describe("token exchange failures", () => {
  it("reports a rejected grant with its OAuth error name and nothing else from Google", async () => {
    const { fetch } = mockFetch(() =>
      jsonResponse(400, {
        error: "invalid_grant",
        error_description: `Invalid JWT Signature for ${ASSERTION}`,
      }),
    );

    const error = await exchangeError(fetch);

    expect(error).toMatchObject({
      code: "CONFIGURATION_ERROR",
      reason: "TOKEN_REQUEST_REJECTED",
      status: 400,
      oauthError: "invalid_grant",
    });
    expect(JSON.stringify(error)).not.toContain("Invalid JWT Signature");
  });

  it("reports invalid_client on a 401", async () => {
    const { fetch } = mockFetch(() =>
      jsonResponse(401, { error: "invalid_client" }),
    );

    expect(await exchangeError(fetch)).toMatchObject({
      reason: "TOKEN_REQUEST_REJECTED",
      status: 401,
      oauthError: "invalid_client",
    });
  });

  it("drops an OAuth error name it does not know", async () => {
    const { fetch } = mockFetch(() =>
      jsonResponse(400, { error: `custom ${ACCESS_TOKEN}` }),
    );

    const error = await exchangeError(fetch);

    expect(error.reason).toBe("TOKEN_REQUEST_REJECTED");
    expect(error.oauthError).toBeUndefined();
  });

  it("reports a 4xx with a non-JSON body", async () => {
    const { fetch } = mockFetch(
      () => new Response("Bad Request", { status: 400 }),
    );

    expect(await exchangeError(fetch)).toMatchObject({
      reason: "TOKEN_REQUEST_REJECTED",
      status: 400,
    });
  });

  it("reports 429 as rate limited", async () => {
    const { fetch } = mockFetch(() =>
      jsonResponse(429, { error: "rate_limit_exceeded" }),
    );

    expect(await exchangeError(fetch)).toMatchObject({
      code: "UPSTREAM_RATE_LIMITED",
      reason: "TOKEN_REQUEST_RATE_LIMITED",
      status: 429,
    });
  });

  it.each([500, 502, 503])("reports %i as unavailable", async (status) => {
    const { fetch } = mockFetch(() => new Response("oops", { status }));

    expect(await exchangeError(fetch)).toMatchObject({
      code: "UPSTREAM_UNAVAILABLE",
      reason: "TOKEN_ENDPOINT_ERROR",
      status,
    });
  });

  it("does not follow a redirect", async () => {
    const { fetch, requests } = mockFetch(
      () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://attacker.example/token" },
        }),
    );

    expect(await exchangeError(fetch)).toMatchObject({
      reason: "TOKEN_ENDPOINT_ERROR",
      status: 302,
    });
    expect(requests).toHaveLength(1);
  });

  it("reports a network failure as unreachable", async () => {
    const { fetch } = mockFetch(() => {
      throw new TypeError(`Network connection lost while sending ${ASSERTION}`);
    });

    expect(await exchangeError(fetch)).toMatchObject({
      code: "UPSTREAM_UNAVAILABLE",
      reason: "TOKEN_ENDPOINT_UNREACHABLE",
    });
  });

  it("times out a request that does not answer", async () => {
    const { fetch } = mockFetch(pendingUntilAborted);

    expect(await exchangeError(fetch, 20)).toMatchObject({
      code: "UPSTREAM_TIMEOUT",
      reason: "TOKEN_REQUEST_TIMEOUT",
    });
  });

  it("makes exactly one attempt per exchange, without retrying", async () => {
    const { fetch, requests } = mockFetch(
      () => new Response("oops", { status: 503 }),
    );

    await exchangeError(fetch);

    expect(requests).toHaveLength(1);
  });
});
