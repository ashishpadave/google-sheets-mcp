import { beforeAll, describe, expect, it } from "vitest";
import { GoogleAuthError } from "../src/google/errors";
import {
  ASSERTION_LIFETIME_SECONDS,
  GOOGLE_SHEETS_SCOPE,
  GOOGLE_TOKEN_URL,
  createSignedAssertion,
  importServiceAccountKey,
} from "../src/google/service-account-jwt";
import {
  createTestServiceAccount,
  decodeJwt,
  expectNoSecrets,
  pemBody,
  toPem,
  verifyJwtSignature,
  type TestServiceAccount,
} from "./helpers/google";

// 2026-12-22T10:00:00.750Z
const NOW_MS = Date.UTC(2026, 11, 22, 10, 0, 0, 750);

let account: TestServiceAccount;
let otherAccount: TestServiceAccount;

beforeAll(async () => {
  [account, otherAccount] = await Promise.all([
    createTestServiceAccount(),
    createTestServiceAccount(),
  ]);
});

async function sign(nowMs = NOW_MS): Promise<string> {
  return createSignedAssertion({
    clientEmail: account.clientEmail,
    signingKey: await importServiceAccountKey(account.privateKeyPem),
    nowMs,
  });
}

describe("service-account JWT assertion", () => {
  it("has an RS256 JWT header", async () => {
    expect(decodeJwt(await sign()).header).toEqual({
      alg: "RS256",
      typ: "JWT",
    });
  });

  it("carries Google's required claims, with the Sheets scope and token audience", async () => {
    const iat = Math.floor(NOW_MS / 1000);

    expect(decodeJwt(await sign()).claims).toEqual({
      iss: account.clientEmail,
      scope: "https://www.googleapis.com/auth/spreadsheets",
      aud: "https://oauth2.googleapis.com/token",
      iat,
      exp: iat + 3600,
    });
    expect(GOOGLE_SHEETS_SCOPE).toBe(
      "https://www.googleapis.com/auth/spreadsheets",
    );
    expect(GOOGLE_TOKEN_URL).toBe("https://oauth2.googleapis.com/token");
  });

  it("expires no more than one hour after it is issued", async () => {
    const { claims } = decodeJwt(await sign());

    expect(ASSERTION_LIFETIME_SECONDS).toBe(3600);
    expect(Number(claims["exp"]) - Number(claims["iat"])).toBe(3600);
  });

  it("uses unpadded base64url segments", async () => {
    const jwt = await sign();

    expect(jwt.split(".")).toHaveLength(3);
    expect(jwt).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  });

  it("is signed with RSASSA-PKCS1-v1_5 SHA-256 by the service-account key", async () => {
    const jwt = await sign();

    expect(decodeJwt(jwt).signature).toHaveLength(256); // 2048-bit RSA
    expect(await verifyJwtSignature(jwt, account.publicKey)).toBe(true);
  });

  it("does not verify with a different key", async () => {
    expect(await verifyJwtSignature(await sign(), otherAccount.publicKey)).toBe(
      false,
    );
  });

  it("does not verify once its claims are altered", async () => {
    const [header, , signature] = (await sign()).split(".");
    const forged = (await sign(NOW_MS + 60_000)).split(".")[1];

    expect(
      await verifyJwtSignature(
        `${header}.${forged}.${signature}`,
        account.publicKey,
      ),
    ).toBe(false);
  });
});

describe("importServiceAccountKey", () => {
  it("imports a non-extractable key usable only for signing", async () => {
    const key = await importServiceAccountKey(account.privateKeyPem);

    expect(key.type).toBe("private");
    expect(key.extractable).toBe(false);
    expect(key.usages).toEqual(["sign"]);
    expect(key.algorithm).toMatchObject({
      name: "RSASSA-PKCS1-v1_5",
      hash: { name: "SHA-256" },
    });
    await expect(crypto.subtle.exportKey("pkcs8", key)).rejects.toThrow();
  });

  it("accepts a PEM whose line breaks are escaped as \\n", async () => {
    const key = await importServiceAccountKey(
      account.privateKeyPem.replace(/\n/g, "\\n"),
    );

    expect(key.type).toBe("private");
  });

  it.each([
    ["is not PEM", () => "not a key"],
    [
      "is PKCS#1",
      () => account.privateKeyPem.replace(/PRIVATE KEY/g, "RSA PRIVATE KEY"),
    ],
    [
      "holds bytes that are not a key",
      () => toPem(new Uint8Array(64).fill(7), "PRIVATE KEY"),
    ],
    [
      "is truncated",
      () => {
        const body = pemBody(account.privateKeyPem);
        return toPem(
          Uint8Array.from(atob(body), (c) => c.charCodeAt(0)).slice(0, 300),
          "PRIVATE KEY",
        );
      },
    ],
  ])("rejects a key that %s, without revealing it", async (_, pem) => {
    const error = await importServiceAccountKey(pem()).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(GoogleAuthError);
    expect(error).toMatchObject({
      code: "CONFIGURATION_ERROR",
      reason: "INVALID_PRIVATE_KEY",
    });
    expectNoSecrets(error, [pemBody(account.privateKeyPem).slice(0, 64)]);
  });
});
