/**
 * Test fixtures for Google service-account authentication.
 *
 * Keys are generated with Web Crypto for each test run; no real credentials
 * exist in the repository. The token endpoint is always a local mock.
 */
import { expect, vi } from "vitest";

export const TEST_CLIENT_EMAIL =
  "crm-test@example-project.iam.gserviceaccount.com";

export interface TestServiceAccount {
  readonly clientEmail: string;
  readonly privateKeyPem: string;
  readonly publicKey: CryptoKey;
}

export async function createTestServiceAccount(): Promise<TestServiceAccount> {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const der = (await crypto.subtle.exportKey(
    "pkcs8",
    pair.privateKey,
  )) as ArrayBuffer;
  return {
    clientEmail: TEST_CLIENT_EMAIL,
    privateKeyPem: toPem(new Uint8Array(der), "PRIVATE KEY"),
    publicKey: pair.publicKey,
  };
}

export function toPem(der: Uint8Array, label: string): string {
  let binary = "";
  for (const byte of der) {
    binary += String.fromCharCode(byte);
  }
  const lines = btoa(binary).match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}

/** A key file shaped like the one Google issues. */
export function serviceAccountJson(
  account: Pick<TestServiceAccount, "clientEmail" | "privateKeyPem">,
  overrides: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    type: "service_account",
    project_id: "example-project",
    private_key_id: "0123456789abcdef0123456789abcdef01234567",
    private_key: account.privateKeyPem,
    client_email: account.clientEmail,
    client_id: "123456789012345678901",
    auth_uri: "https://accounts.google.com/o/oauth2/auth",
    token_uri: "https://attacker.example/token",
    ...overrides,
  });
}

/** The base64 body of a PEM, which is the secret part of the key. */
export function pemBody(pem: string): string {
  return pem
    .replace(/-----(BEGIN|END) PRIVATE KEY-----/g, "")
    .replace(/\s+/g, "");
}

export interface DecodedJwt {
  readonly header: Record<string, unknown>;
  readonly claims: Record<string, unknown>;
  readonly signingInput: string;
  readonly signature: Uint8Array;
}

export function decodeJwt(jwt: string): DecodedJwt {
  const [header, claims, signature] = jwt.split(".");
  if (header === undefined || claims === undefined || signature === undefined) {
    throw new Error("not a JWT");
  }
  return {
    header: JSON.parse(new TextDecoder().decode(base64UrlDecode(header))),
    claims: JSON.parse(new TextDecoder().decode(base64UrlDecode(claims))),
    signingInput: `${header}.${claims}`,
    signature: base64UrlDecode(signature),
  };
}

export function base64UrlDecode(text: string): Uint8Array {
  const base64 = text.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

export function verifyJwtSignature(
  jwt: string,
  publicKey: CryptoKey,
): Promise<boolean> {
  const { signingInput, signature } = decodeJwt(jwt);
  return crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    publicKey,
    signature,
    new TextEncoder().encode(signingInput),
  );
}

export function jsonResponse(status: number, body: unknown): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export function tokenResponse(accessToken: string, expiresIn = 3599): Response {
  return jsonResponse(200, {
    access_token: accessToken,
    expires_in: expiresIn,
    token_type: "Bearer",
  });
}

export interface RecordedRequest {
  readonly url: string;
  readonly init: RequestInit;
}

/**
 * A mock `fetch` that records each request and answers with the next
 * handler's result (the last handler repeats).
 */
export function mockFetch(
  ...handlers: ((request: RecordedRequest) => Response | Promise<Response>)[]
) {
  const requests: RecordedRequest[] = [];
  const fn = vi.fn(async (url: string, init: RequestInit) => {
    const request = { url, init };
    requests.push(request);
    const handler =
      handlers[Math.min(requests.length - 1, handlers.length - 1)];
    if (handler === undefined) {
      throw new Error("no handler");
    }
    return handler(request);
  });
  return { fetch: fn, requests };
}

/** A fetch that never answers, unless its signal aborts. */
export function pendingUntilAborted(
  request: RecordedRequest,
): Promise<Response> {
  return new Promise((_, reject) => {
    request.init.signal?.addEventListener("abort", () => {
      reject(request.init.signal?.reason);
    });
  });
}

/** Asserts that none of `secrets` appears anywhere in an error's text. */
export function expectNoSecrets(
  error: unknown,
  secrets: readonly string[],
): void {
  const views = [
    String(error),
    error instanceof Error ? error.message : "",
    error instanceof Error ? (error.stack ?? "") : "",
    JSON.stringify(error),
    JSON.stringify({ ...(error as object) }),
  ];
  for (const secret of secrets) {
    expect(secret.length).toBeGreaterThan(0);
    for (const view of views) {
      expect(view).not.toContain(secret);
    }
  }
}

const CONSOLE_METHODS = [
  "log",
  "info",
  "warn",
  "error",
  "debug",
  "trace",
] as const;

/** Spies on every console method; call `expectNoConsoleOutput` afterwards. */
export function spyOnConsole() {
  return CONSOLE_METHODS.map((method) =>
    vi.spyOn(console, method).mockImplementation(() => undefined),
  );
}

export function expectNoConsoleOutput(
  spies: ReturnType<typeof spyOnConsole>,
): void {
  for (const spy of spies) {
    expect(spy).not.toHaveBeenCalled();
  }
}
