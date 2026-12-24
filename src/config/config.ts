/**
 * Runtime configuration (architecture section 8, ADR-005).
 *
 * A Worker has no startup phase, so configuration is validated when it is
 * first needed: `getConfig(env)` parses the Worker's bindings once per `env`
 * object and returns typed, validated values, or throws `ConfigurationError`.
 *
 * Errors name the variable and the kind of problem only. They never contain a
 * configured value, so they are safe to log or map to a client error.
 *
 * Supported service-account secret format: `GOOGLE_SERVICE_ACCOUNT_JSON`
 * holds the JSON key file that Google issues for the service account,
 * unchanged. Only `type`, `client_email` and `private_key` are read. Other
 * fields, including `token_uri`, are ignored: the token endpoint is fixed in
 * code.
 */
import { decodePkcs8Pem } from "../google/pem";

export interface ServiceAccountCredentials {
  readonly clientEmail: string;
  /** Unencrypted PKCS#8 PEM, as in the key file's `private_key` field. */
  readonly privateKeyPem: string;
}

export interface AppConfig {
  readonly serviceAccount: ServiceAccountCredentials;
  readonly spreadsheetId: string;
  readonly sheetName: string;
  readonly mcpBearerToken: string;
}

/** Names of the Worker variables and secrets read by `getConfig`. */
export const CONFIG_KEYS = {
  serviceAccountJson: "GOOGLE_SERVICE_ACCOUNT_JSON",
  spreadsheetId: "GOOGLE_SPREADSHEET_ID",
  sheetName: "GOOGLE_SHEET_NAME",
  mcpBearerToken: "MCP_BEARER_TOKEN",
} as const;

export type ConfigKey = (typeof CONFIG_KEYS)[keyof typeof CONFIG_KEYS];

export type ConfigProblem = "missing" | "invalid";

export interface ConfigIssue {
  readonly key: ConfigKey;
  readonly problem: ConfigProblem;
  /** Fixed description of the rule that failed. Never contains the value. */
  readonly detail: string;
}

/**
 * Required configuration is missing or malformed. `issues` lists every
 * problem found, by variable name; values are never included.
 */
export class ConfigurationError extends Error {
  readonly code = "CONFIGURATION_ERROR";
  readonly issues: readonly ConfigIssue[];

  constructor(issues: readonly ConfigIssue[]) {
    super(
      `Invalid configuration: ${issues
        .map((issue) => `${issue.key} is ${issue.problem}`)
        .join("; ")}.`,
    );
    this.name = "ConfigurationError";
    this.issues = issues;
  }
}

// Limits on configured values. They reject obvious mistakes; they are not a
// guarantee that Google will accept the value.
const SPREADSHEET_ID = /^[A-Za-z0-9_-]{20,128}$/;
const SHEET_NAME_MAX_LENGTH = 100; // Google Sheets' own limit on sheet titles.
// Printable characters only: no control characters (C0, DEL, C1).
// biome-ignore lint/suspicious/noControlCharactersInRegex: this pattern exists to detect control characters.
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/;
// RFC 6750 b64token characters; at least 32 of them for a high-entropy token.
const BEARER_TOKEN = /^[A-Za-z0-9\-._~+/]+=*$/;
const BEARER_TOKEN_MIN_LENGTH = 32;
const BEARER_TOKEN_MAX_LENGTH = 512;
const SERVICE_ACCOUNT_EMAIL =
  /^[^\s@]{1,64}@[a-z0-9.-]+\.gserviceaccount\.com$/;
const SERVICE_ACCOUNT_JSON_MAX_LENGTH = 16 * 1024;

type Validated<T> = { ok: true; value: T } | { ok: false; issue: ConfigIssue };

const configCache = new WeakMap<object, AppConfig>();

/**
 * Returns the validated configuration for this Worker's `env`.
 *
 * The result is cached per `env` object, which is stable within an isolate.
 * Failures are not cached: the next call validates again.
 */
export function getConfig(env: object): AppConfig {
  const cached = configCache.get(env);
  if (cached !== undefined) {
    return cached;
  }
  const config = parseConfig(env);
  configCache.set(env, config);
  return config;
}

/**
 * Returns the validated `MCP_BEARER_TOKEN` alone, so that authentication does
 * not depend on the Google configuration. Throws `ConfigurationError`.
 */
export function getMcpBearerToken(env: object): string {
  const values = env as Readonly<Record<string, unknown>>;
  const token = parseBearerToken(values[CONFIG_KEYS.mcpBearerToken]);
  if (!token.ok) {
    throw new ConfigurationError([token.issue]);
  }
  return token.value;
}

/**
 * Returns the validated spreadsheet ID and worksheet name alone, which
 * identify the write coordinator. Journal administration needs them on a
 * Worker whose secrets are missing. Throws `ConfigurationError`.
 */
export function getCoordinatorLocation(
  env: object,
): Pick<AppConfig, "spreadsheetId" | "sheetName"> {
  const values = env as Readonly<Record<string, unknown>>;
  const spreadsheetId = parseSpreadsheetId(values[CONFIG_KEYS.spreadsheetId]);
  const sheetName = parseSheetName(values[CONFIG_KEYS.sheetName]);
  if (!spreadsheetId.ok || !sheetName.ok) {
    throw new ConfigurationError(
      [spreadsheetId, sheetName]
        .filter((result) => !result.ok)
        .map((result) => result.issue),
    );
  }
  return { spreadsheetId: spreadsheetId.value, sheetName: sheetName.value };
}

/** Validates configuration without caching. Throws `ConfigurationError`. */
export function parseConfig(env: object): AppConfig {
  const values = env as Readonly<Record<string, unknown>>;
  const serviceAccount = parseServiceAccount(
    values[CONFIG_KEYS.serviceAccountJson],
  );
  const spreadsheetId = parseSpreadsheetId(values[CONFIG_KEYS.spreadsheetId]);
  const sheetName = parseSheetName(values[CONFIG_KEYS.sheetName]);
  const mcpBearerToken = parseBearerToken(values[CONFIG_KEYS.mcpBearerToken]);

  if (
    !serviceAccount.ok ||
    !spreadsheetId.ok ||
    !sheetName.ok ||
    !mcpBearerToken.ok
  ) {
    const issues = [serviceAccount, spreadsheetId, sheetName, mcpBearerToken]
      .filter((result) => !result.ok)
      .map((result) => result.issue);
    throw new ConfigurationError(issues);
  }

  return Object.freeze({
    serviceAccount: Object.freeze(serviceAccount.value),
    spreadsheetId: spreadsheetId.value,
    sheetName: sheetName.value,
    mcpBearerToken: mcpBearerToken.value,
  });
}

function missing(key: ConfigKey): Validated<never> {
  return { ok: false, issue: { key, problem: "missing", detail: "not set" } };
}

function invalid(key: ConfigKey, detail: string): Validated<never> {
  return { ok: false, issue: { key, problem: "invalid", detail } };
}

function isBlank(value: unknown): boolean {
  return value === undefined || value === null || value === "";
}

function parseServiceAccount(
  value: unknown,
): Validated<ServiceAccountCredentials> {
  const key = CONFIG_KEYS.serviceAccountJson;
  if (isBlank(value)) {
    return missing(key);
  }
  if (typeof value !== "string") {
    return invalid(key, "must be a string");
  }
  if (value.length > SERVICE_ACCOUNT_JSON_MAX_LENGTH) {
    return invalid(key, "is too long");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    // The parser's message can quote part of the input, so it is discarded.
    return invalid(key, "is not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return invalid(key, "must be a JSON object");
  }

  const fields = parsed as Readonly<Record<string, unknown>>;
  if (fields["type"] !== "service_account") {
    return invalid(key, 'field "type" must be "service_account"');
  }
  const clientEmail = fields["client_email"];
  if (
    typeof clientEmail !== "string" ||
    !SERVICE_ACCOUNT_EMAIL.test(clientEmail)
  ) {
    return invalid(key, 'field "client_email" must be a service-account email');
  }
  const privateKeyPem = fields["private_key"];
  if (
    typeof privateKeyPem !== "string" ||
    decodePkcs8Pem(privateKeyPem) === undefined
  ) {
    return invalid(key, 'field "private_key" must be a PKCS#8 PEM private key');
  }

  return { ok: true, value: { clientEmail, privateKeyPem } };
}

function parseSpreadsheetId(value: unknown): Validated<string> {
  const key = CONFIG_KEYS.spreadsheetId;
  if (isBlank(value)) {
    return missing(key);
  }
  if (typeof value !== "string" || !SPREADSHEET_ID.test(value)) {
    return invalid(key, "must be 20-128 characters: letters, digits, - or _");
  }
  return { ok: true, value };
}

function parseSheetName(value: unknown): Validated<string> {
  const key = CONFIG_KEYS.sheetName;
  if (isBlank(value)) {
    return missing(key);
  }
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > SHEET_NAME_MAX_LENGTH ||
    CONTROL_CHARACTERS.test(value)
  ) {
    return invalid(
      key,
      `must be 1-${SHEET_NAME_MAX_LENGTH} printable characters, not only spaces`,
    );
  }
  return { ok: true, value };
}

function parseBearerToken(value: unknown): Validated<string> {
  const key = CONFIG_KEYS.mcpBearerToken;
  if (isBlank(value)) {
    return missing(key);
  }
  if (
    typeof value !== "string" ||
    value.length < BEARER_TOKEN_MIN_LENGTH ||
    value.length > BEARER_TOKEN_MAX_LENGTH ||
    !BEARER_TOKEN.test(value)
  ) {
    return invalid(
      key,
      `must be ${BEARER_TOKEN_MIN_LENGTH}-${BEARER_TOKEN_MAX_LENGTH} token characters (A-Z a-z 0-9 - . _ ~ + /, optional trailing =)`,
    );
  }
  return { ok: true, value };
}
