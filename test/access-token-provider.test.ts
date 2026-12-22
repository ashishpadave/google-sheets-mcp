import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { parseConfig } from "../src/config/config";
import {
  GoogleAccessTokenProvider,
  REFRESH_MARGIN_MS,
  getIsolateAccessTokenProvider,
} from "../src/google/access-token-provider";
import { GoogleAuthError } from "../src/google/errors";
import {
  createTestServiceAccount,
  decodeJwt,
  expectNoConsoleOutput,
  expectNoSecrets,
  jsonResponse,
  mockFetch,
  pemBody,
  pendingUntilAborted,
  serviceAccountJson,
  spyOnConsole,
  tokenResponse,
  toPem,
  verifyJwtSignature,
  type RecordedRequest,
  type TestServiceAccount,
} from "./helpers/google";

const START_MS = 1_800_000_000_000;
const LIFETIME_S = 3600;

let account: TestServiceAccount;
let clockMs: number;
let consoleSpies: ReturnType<typeof spyOnConsole>;

beforeAll(async () => {
  account = await createTestServiceAccount();
});
beforeEach(() => {
  clockMs = START_MS;
  consoleSpies = spyOnConsole();
});
afterEach(() => {
  expectNoConsoleOutput(consoleSpies);
});

function provider(
  fetch: ReturnType<typeof mockFetch>["fetch"],
  options: { timeoutMs?: number; privateKeyPem?: string } = {},
) {
  return new GoogleAccessTokenProvider({
    credentials: {
      clientEmail: account.clientEmail,
      privateKeyPem: options.privateKeyPem ?? account.privateKeyPem,
    },
    fetch,
    now: () => clockMs,
    ...(options.timeoutMs === undefined
      ? {}
      : { timeoutMs: options.timeoutMs }),
  });
}

/** Answers with "token-1", "token-2", ... in order. */
function numberedTokens(expiresIn = LIFETIME_S) {
  let count = 0;
  return () => tokenResponse(`token-${++count}`, expiresIn);
}

/** A fetch handler whose answer the test releases. */
function gate() {
  let release!: (response: Response) => void;
  const answer = new Promise<Response>((resolve) => {
    release = resolve;
  });
  return { handler: () => answer, release };
}

function assertionOf(request: RecordedRequest): string {
  return new URLSearchParams(String(request.init.body)).get("assertion") ?? "";
}

describe("GoogleAccessTokenProvider", () => {
  it("signs a valid assertion and returns the exchanged token", async () => {
    const { fetch, requests } = mockFetch(() => tokenResponse("token-1"));

    expect(await provider(fetch).getAccessToken()).toBe("token-1");

    const assertion = assertionOf(requests[0] as RecordedRequest);
    expect(await verifyJwtSignature(assertion, account.publicKey)).toBe(true);
    expect(decodeJwt(assertion).claims).toMatchObject({
      iss: account.clientEmail,
      iat: START_MS / 1000,
    });
  });

  it("reuses a valid token without another exchange", async () => {
    const { fetch, requests } = mockFetch(numberedTokens());
    const tokens = provider(fetch);

    await tokens.getAccessToken();
    clockMs = START_MS + LIFETIME_S * 1000 - REFRESH_MARGIN_MS - 1;

    expect(await tokens.getAccessToken()).toBe("token-1");
    expect(requests).toHaveLength(1);
  });

  it("refreshes a token once it is within the refresh margin of expiry", async () => {
    const { fetch, requests } = mockFetch(numberedTokens());
    const tokens = provider(fetch);

    await tokens.getAccessToken();
    clockMs = START_MS + LIFETIME_S * 1000 - REFRESH_MARGIN_MS;

    expect(await tokens.getAccessToken()).toBe("token-2");
    expect(requests).toHaveLength(2);
  });

  it("refreshes an expired token", async () => {
    const { fetch, requests } = mockFetch(numberedTokens());
    const tokens = provider(fetch);

    await tokens.getAccessToken();
    clockMs = START_MS + LIFETIME_S * 1000 + 1;

    expect(await tokens.getAccessToken()).toBe("token-2");
    expect(requests).toHaveLength(2);
    expect(
      decodeJwt(assertionOf(requests[1] as RecordedRequest)).claims["iat"],
    ).toBe(Math.floor(clockMs / 1000));
  });

  it("uses a token that is already near expiry when issued, but does not reuse it", async () => {
    const shortLifetime = REFRESH_MARGIN_MS / 1000 - 1;
    const { fetch, requests } = mockFetch(numberedTokens(shortLifetime));
    const tokens = provider(fetch);

    expect(await tokens.getAccessToken()).toBe("token-1");
    expect(await tokens.getAccessToken()).toBe("token-2");
    expect(requests).toHaveLength(2);
  });

  it("shares one in-flight exchange between concurrent callers", async () => {
    const pending = gate();
    const { fetch, requests } = mockFetch(pending.handler);
    const tokens = provider(fetch);

    const callers = Array.from({ length: 20 }, () => tokens.getAccessToken());
    // Let signing finish so the request is sent before it is answered.
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    pending.release(tokenResponse("shared-token"));

    expect(await Promise.all(callers)).toEqual(Array(20).fill("shared-token"));
    expect(requests).toHaveLength(1);
  });

  it("shares one refresh between concurrent callers once the token is near expiry", async () => {
    const { fetch, requests } = mockFetch(numberedTokens());
    const tokens = provider(fetch);
    await tokens.getAccessToken();
    clockMs = START_MS + LIFETIME_S * 1000;

    const results = await Promise.all(
      Array.from({ length: 10 }, () => tokens.getAccessToken()),
    );

    expect(new Set(results)).toEqual(new Set(["token-2"]));
    expect(requests).toHaveLength(2);
  });

  it("does not cache a failed exchange: the next call starts a new one", async () => {
    const { fetch, requests } = mockFetch(
      () => new Response("unavailable", { status: 503 }),
      () => tokenResponse("token-after-failure"),
    );
    const tokens = provider(fetch);

    await expect(tokens.getAccessToken()).rejects.toMatchObject({
      reason: "TOKEN_ENDPOINT_ERROR",
    });
    expect(await tokens.getAccessToken()).toBe("token-after-failure");
    expect(requests).toHaveLength(2);
  });

  it("fails every concurrent caller of a failed exchange, then recovers", async () => {
    const pending = gate();
    const { fetch, requests } = mockFetch(pending.handler, () =>
      tokenResponse("recovered"),
    );
    const tokens = provider(fetch);

    const callers = Array.from({ length: 5 }, () =>
      tokens.getAccessToken().catch((e: unknown) => e),
    );
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    pending.release(jsonResponse(400, { error: "invalid_grant" }));

    for (const error of await Promise.all(callers)) {
      expect(error).toBeInstanceOf(GoogleAuthError);
      expect(error).toMatchObject({
        reason: "TOKEN_REQUEST_REJECTED",
        oauthError: "invalid_grant",
      });
    }
    expect(await tokens.getAccessToken()).toBe("recovered");
    expect(requests).toHaveLength(2);
  });

  it("does not keep a failed exchange after a valid token was cached", async () => {
    const { fetch, requests } = mockFetch(
      numberedTokens(),
      () => new Response("unavailable", { status: 503 }),
      () => tokenResponse("token-3"),
    );
    const tokens = provider(fetch);
    await tokens.getAccessToken();
    clockMs = START_MS + LIFETIME_S * 1000;

    await expect(tokens.getAccessToken()).rejects.toBeInstanceOf(
      GoogleAuthError,
    );
    expect(await tokens.getAccessToken()).toBe("token-3");
    expect(requests).toHaveLength(3);
  });

  it("times out a caller of an exchange that never finishes, and abandons that exchange", async () => {
    const { fetch, requests } = mockFetch(
      // Ignores its abort signal, as an exchange whose request was cancelled might.
      () => new Promise<Response>(() => undefined),
      () => tokenResponse("fresh-token"),
    );
    const tokens = provider(fetch, { timeoutMs: 30 });

    await expect(tokens.getAccessToken()).rejects.toMatchObject({
      code: "UPSTREAM_TIMEOUT",
      reason: "TOKEN_REQUEST_TIMEOUT",
    });
    clockMs += 30;

    expect(await tokens.getAccessToken()).toBe("fresh-token");
    expect(requests).toHaveLength(2);
  });

  it("aborts the token request at the time limit", async () => {
    const { fetch } = mockFetch(pendingUntilAborted);

    await expect(
      provider(fetch, { timeoutMs: 30 }).getAccessToken(),
    ).rejects.toMatchObject({
      reason: "TOKEN_REQUEST_TIMEOUT",
    });
  });

  it("reports an unusable private key without calling Google, and retries the import", async () => {
    const { fetch, requests } = mockFetch(() => tokenResponse("never"));
    const tokens = provider(fetch, {
      privateKeyPem: toPem(new Uint8Array(64), "PRIVATE KEY"),
    });

    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(tokens.getAccessToken()).rejects.toMatchObject({
        code: "CONFIGURATION_ERROR",
        reason: "INVALID_PRIVATE_KEY",
      });
    }
    expect(requests).toHaveLength(0);
  });

  it("never exposes the key, assertion or access token in its errors", async () => {
    const { fetch, requests } = mockFetch(() =>
      jsonResponse(400, {
        error: "invalid_grant",
        error_description: "details",
      }),
    );

    const error = await provider(fetch)
      .getAccessToken()
      .catch((e: unknown) => e);

    expectNoSecrets(error, [
      pemBody(account.privateKeyPem).slice(0, 64),
      assertionOf(requests[0] as RecordedRequest),
    ]);
  });
});

describe("getIsolateAccessTokenProvider", () => {
  it("returns one provider per configured credentials object", () => {
    const env = {
      GOOGLE_SERVICE_ACCOUNT_JSON: serviceAccountJson(account),
      GOOGLE_SPREADSHEET_ID: "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_ab",
      GOOGLE_SHEET_NAME: "Contacts",
      MCP_BEARER_TOKEN: "a".repeat(32),
    };
    const credentials = parseConfig(env).serviceAccount;

    const first = getIsolateAccessTokenProvider(credentials);

    expect(getIsolateAccessTokenProvider(credentials)).toBe(first);
    expect(
      getIsolateAccessTokenProvider(parseConfig(env).serviceAccount),
    ).not.toBe(first);
  });
});
