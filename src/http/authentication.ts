/**
 * Bearer-token authentication for the MCP endpoint (ADR-002, FR-05).
 *
 * `authenticate` runs at the HTTP boundary, before any MCP handling. It
 * returns the response that rejects the request, or an identifier for the
 * token when the request carries the configured one.
 *
 * It fails closed: without a valid `MCP_BEARER_TOKEN` no request is accepted,
 * whatever it carries. Only that value is checked here, so invalid Google
 * configuration is still reported by the tool that needs it.
 *
 * Every rejected credential gets the same 401, which does not say whether the
 * header was missing, malformed or wrong. No token or header value reaches a
 * response, an error or a log line.
 */
import { ConfigurationError, getMcpBearerToken } from "../config/config";
import { serverNotConfigured, unauthenticated } from "./responses";

// RFC 6750 credentials. The scheme is case-insensitive (RFC 9110).
const BEARER_CREDENTIALS = /^Bearer +([A-Za-z0-9\-._~+/]+=*)$/i;

export type AuthenticationResult =
  | {
      readonly authenticated: true;
      /**
       * The token's SHA-256 digest in hexadecimal. It tells tokens apart
       * without holding the token. For use in memory only: never log or
       * return it.
       */
      readonly tokenId: string;
    }
  | { readonly authenticated: false; readonly response: Response };

export async function authenticate(
  request: Request,
  env: object,
): Promise<AuthenticationResult> {
  let expected: string;
  try {
    expected = getMcpBearerToken(env);
  } catch (error) {
    if (!(error instanceof ConfigurationError)) {
      throw error;
    }
    // Names the variable and the kind of problem, never the value.
    console.error(
      JSON.stringify({
        event: "authentication_unavailable",
        code: error.code,
        issues: error.issues.map(({ key, problem }) => ({ key, problem })),
      }),
    );
    return { authenticated: false, response: serverNotConfigured() };
  }

  const header = request.headers.get("authorization") ?? "";
  const presented = BEARER_CREDENTIALS.exec(header)?.[1];
  const tokenId =
    presented === undefined
      ? undefined
      : await matchingTokenId(presented, expected);
  return tokenId === undefined
    ? { authenticated: false, response: unauthenticated() }
    : { authenticated: true, tokenId };
}

/**
 * Compares two tokens in constant time, and returns the token's identifier
 * when they match. `timingSafeEqual` requires inputs of equal length, so the
 * SHA-256 digests are compared: the time taken reveals neither the configured
 * token's length nor how much of it matched.
 */
async function matchingTokenId(
  presented: string,
  expected: string,
): Promise<string | undefined> {
  const [digest, expectedDigest] = await Promise.all([
    sha256(presented),
    sha256(expected),
  ]);
  return crypto.subtle.timingSafeEqual(digest, expectedDigest)
    ? Array.from(new Uint8Array(digest), (byte) =>
        byte.toString(16).padStart(2, "0"),
      ).join("")
    : undefined;
}

function sha256(text: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
}
