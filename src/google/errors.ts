/**
 * Errors raised while obtaining a Google access token.
 *
 * `code` is one of the architecture's safe error categories (architecture,
 * section 10); `reason` says what failed. Messages are fixed strings. They
 * never contain credentials, private keys, JWT assertions, access tokens or
 * Google's response text. Only an OAuth error name from a fixed list is kept.
 */

export type GoogleAuthErrorCode =
  | "CONFIGURATION_ERROR"
  | "UPSTREAM_RATE_LIMITED"
  | "UPSTREAM_TIMEOUT"
  | "UPSTREAM_UNAVAILABLE";

export type GoogleAuthErrorReason =
  /** The private key could not be imported for RS256 signing. */
  | "INVALID_PRIVATE_KEY"
  /** Google refused the assertion (HTTP 4xx other than 429). */
  | "TOKEN_REQUEST_REJECTED"
  /** Google answered HTTP 429. */
  | "TOKEN_REQUEST_RATE_LIMITED"
  /** HTTP 5xx, an unexpected status or a redirect. */
  | "TOKEN_ENDPOINT_ERROR"
  /** The request could not be sent or the connection failed. */
  | "TOKEN_ENDPOINT_UNREACHABLE"
  /** No answer within the time limit. */
  | "TOKEN_REQUEST_TIMEOUT"
  /** A success status, but the body is not a valid token response. */
  | "INVALID_TOKEN_RESPONSE";

/** OAuth error names (RFC 6749, section 5.2) that may be reported. */
export const KNOWN_OAUTH_ERRORS = [
  "invalid_request",
  "invalid_client",
  "invalid_grant",
  "unauthorized_client",
  "unsupported_grant_type",
  "invalid_scope",
] as const;

export type OAuthErrorName = (typeof KNOWN_OAUTH_ERRORS)[number];

const CODES: Record<GoogleAuthErrorReason, GoogleAuthErrorCode> = {
  INVALID_PRIVATE_KEY: "CONFIGURATION_ERROR",
  TOKEN_REQUEST_REJECTED: "CONFIGURATION_ERROR",
  TOKEN_REQUEST_RATE_LIMITED: "UPSTREAM_RATE_LIMITED",
  TOKEN_ENDPOINT_ERROR: "UPSTREAM_UNAVAILABLE",
  TOKEN_ENDPOINT_UNREACHABLE: "UPSTREAM_UNAVAILABLE",
  TOKEN_REQUEST_TIMEOUT: "UPSTREAM_TIMEOUT",
  INVALID_TOKEN_RESPONSE: "UPSTREAM_UNAVAILABLE",
};

const MESSAGES: Record<GoogleAuthErrorReason, string> = {
  INVALID_PRIVATE_KEY:
    "The service-account private key could not be imported for RS256 signing.",
  TOKEN_REQUEST_REJECTED: "Google rejected the service-account token request.",
  TOKEN_REQUEST_RATE_LIMITED: "Google rate-limited the token request.",
  TOKEN_ENDPOINT_ERROR: "Google's token endpoint returned an error.",
  TOKEN_ENDPOINT_UNREACHABLE: "Google's token endpoint could not be reached.",
  TOKEN_REQUEST_TIMEOUT: "Google's token endpoint did not answer in time.",
  INVALID_TOKEN_RESPONSE:
    "Google's token endpoint returned an invalid response.",
};

export interface GoogleAuthErrorDetails {
  /** HTTP status of the token endpoint's answer, when there was one. */
  readonly status?: number;
  /** OAuth error name from Google's answer, when it is a known one. */
  readonly oauthError?: OAuthErrorName;
}

export class GoogleAuthError extends Error {
  readonly code: GoogleAuthErrorCode;
  readonly reason: GoogleAuthErrorReason;
  readonly status: number | undefined;
  readonly oauthError: OAuthErrorName | undefined;

  constructor(
    reason: GoogleAuthErrorReason,
    details: GoogleAuthErrorDetails = {},
  ) {
    super(MESSAGES[reason]);
    this.name = "GoogleAuthError";
    this.code = CODES[reason];
    this.reason = reason;
    this.status = details.status;
    this.oauthError = details.oauthError;
  }
}
