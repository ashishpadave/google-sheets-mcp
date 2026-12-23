/**
 * Bearer-token authentication for the MCP endpoint (ADR-002, FR-05).
 *
 * `authenticate` runs at the HTTP boundary, before any MCP handling. It
 * returns the response that rejects the request, or `undefined` when the
 * request carries the configured token.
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

export async function authenticate(
  request: Request,
  env: object,
): Promise<Response | undefined> {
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
    return serverNotConfigured();
  }

  const header = request.headers.get("authorization") ?? "";
  const presented = BEARER_CREDENTIALS.exec(header)?.[1];
  if (presented === undefined || !(await tokensMatch(presented, expected))) {
    return unauthenticated();
  }
  return undefined;
}

/**
 * Compares two tokens in constant time. `timingSafeEqual` requires inputs of
 * equal length, so the SHA-256 digests are compared: the time taken reveals
 * neither the configured token's length nor how much of it matched.
 */
async function tokensMatch(a: string, b: string): Promise<boolean> {
  const [digestA, digestB] = await Promise.all([sha256(a), sha256(b)]);
  return crypto.subtle.timingSafeEqual(digestA, digestB);
}

function sha256(text: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
}
