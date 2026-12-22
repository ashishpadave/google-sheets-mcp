/**
 * Google service-account JWT assertion, signed with Web Crypto (ADR-005).
 *
 * Follows Google's "OAuth 2.0 for server to server applications" flow: an
 * RS256 JWT with `iss`, `scope`, `aud`, `iat` and `exp` (at most one hour
 * after `iat`), exchanged at the token endpoint for an access token.
 * Uses `crypto.subtle` and `btoa` only; no Node.js APIs.
 */
import { GoogleAuthError } from "./errors";
import { decodePkcs8Pem } from "./pem";

/** Google's OAuth 2.0 token endpoint. Fixed in code, never configured. */
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";

/** Read and write access to spreadsheets shared with the service account. */
export const GOOGLE_SHEETS_SCOPE =
  "https://www.googleapis.com/auth/spreadsheets";

/** Assertion lifetime: Google's maximum of one hour. */
export const ASSERTION_LIFETIME_SECONDS = 3600;

const RS256: SubtleCryptoImportKeyAlgorithm = {
  name: "RSASSA-PKCS1-v1_5",
  hash: "SHA-256",
};

/**
 * Imports a PKCS#8 PEM private key as a non-extractable RS256 signing key.
 * Throws `GoogleAuthError` (`INVALID_PRIVATE_KEY`) if it cannot be imported.
 */
export async function importServiceAccountKey(
  privateKeyPem: string,
): Promise<CryptoKey> {
  const der = decodePkcs8Pem(privateKeyPem);
  if (der === undefined) {
    throw new GoogleAuthError("INVALID_PRIVATE_KEY");
  }
  try {
    return await crypto.subtle.importKey("pkcs8", der, RS256, false, ["sign"]);
  } catch {
    // The runtime's message is dropped: it can describe the key material.
    throw new GoogleAuthError("INVALID_PRIVATE_KEY");
  }
}

export interface AssertionClaims {
  readonly iss: string;
  readonly scope: string;
  readonly aud: string;
  readonly iat: number;
  readonly exp: number;
}

export interface CreateAssertionOptions {
  readonly clientEmail: string;
  readonly signingKey: CryptoKey;
  /** Current time in milliseconds since the epoch. */
  readonly nowMs: number;
  readonly scope?: string;
}

/** Builds the assertion's claims for the given issue time. */
export function buildAssertionClaims(
  clientEmail: string,
  nowMs: number,
  scope: string = GOOGLE_SHEETS_SCOPE,
): AssertionClaims {
  const iat = Math.floor(nowMs / 1000);
  return {
    iss: clientEmail,
    scope,
    aud: GOOGLE_TOKEN_URL,
    iat,
    exp: iat + ASSERTION_LIFETIME_SECONDS,
  };
}

/** Returns a signed JWT assertion (`header.claims.signature`). */
export async function createSignedAssertion(
  options: CreateAssertionOptions,
): Promise<string> {
  const header = { alg: "RS256", typ: "JWT" };
  const claims = buildAssertionClaims(
    options.clientEmail,
    options.nowMs,
    options.scope,
  );
  const signingInput = `${base64UrlEncodeJson(header)}.${base64UrlEncodeJson(claims)}`;
  const signature = await crypto.subtle.sign(
    RS256,
    options.signingKey,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`;
}

function base64UrlEncodeJson(value: unknown): string {
  return base64UrlEncode(new TextEncoder().encode(JSON.stringify(value)));
}

/** Base64url without padding (RFC 7515, section 2). */
export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}
