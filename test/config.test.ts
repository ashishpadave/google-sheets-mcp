import { beforeAll, describe, expect, it } from "vitest";
import {
  CONFIG_KEYS,
  ConfigurationError,
  getConfig,
  parseConfig,
} from "../src/config/config";
import {
  createTestServiceAccount,
  expectNoSecrets,
  pemBody,
  serviceAccountJson,
  toPem,
  type TestServiceAccount,
} from "./helpers/google";

const SPREADSHEET_ID = "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_ab";
const BEARER_TOKEN = "mcp-test-token-Qm9yZWQ0Y2FzdWFsUmVhZGVyMTIz";

let account: TestServiceAccount;
let validEnv: Record<string, unknown>;

beforeAll(async () => {
  account = await createTestServiceAccount();
  validEnv = {
    GOOGLE_SERVICE_ACCOUNT_JSON: serviceAccountJson(account),
    GOOGLE_SPREADSHEET_ID: SPREADSHEET_ID,
    GOOGLE_SHEET_NAME: "Contacts",
    MCP_BEARER_TOKEN: BEARER_TOKEN,
  };
});

function configError(env: Record<string, unknown>): ConfigurationError {
  try {
    parseConfig(env);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigurationError);
    return error as ConfigurationError;
  }
  throw new Error("expected a ConfigurationError");
}

function secrets(): string[] {
  return [BEARER_TOKEN, pemBody(account.privateKeyPem).slice(0, 64)];
}

describe("parseConfig with valid configuration", () => {
  it("returns typed values", () => {
    const config = parseConfig(validEnv);

    expect(config).toEqual({
      serviceAccount: {
        clientEmail: account.clientEmail,
        privateKeyPem: account.privateKeyPem,
      },
      spreadsheetId: SPREADSHEET_ID,
      sheetName: "Contacts",
      mcpBearerToken: BEARER_TOKEN,
    });
  });

  it("reads only client_email and private_key from the key file", () => {
    const config = parseConfig(validEnv);

    // token_uri in the fixture points elsewhere; it must not be carried over.
    expect(Object.keys(config.serviceAccount).sort()).toEqual([
      "clientEmail",
      "privateKeyPem",
    ]);
  });

  it("accepts a private key whose line breaks are escaped as \\n", () => {
    const escaped = account.privateKeyPem.replace(/\n/g, "\\n");
    const env = {
      ...validEnv,
      GOOGLE_SERVICE_ACCOUNT_JSON: serviceAccountJson({
        ...account,
        privateKeyPem: escaped,
      }),
    };

    expect(parseConfig(env).serviceAccount.privateKeyPem).toBe(escaped);
  });

  it("returns a frozen object", () => {
    const config = parseConfig(validEnv);

    expect(Object.isFrozen(config)).toBe(true);
    expect(Object.isFrozen(config.serviceAccount)).toBe(true);
  });
});

describe("parseConfig with missing configuration", () => {
  it("reports every missing variable at once, by name", () => {
    const error = configError({});

    expect(error.code).toBe("CONFIGURATION_ERROR");
    expect(error.issues.map((issue) => [issue.key, issue.problem])).toEqual([
      ["GOOGLE_SERVICE_ACCOUNT_JSON", "missing"],
      ["GOOGLE_SPREADSHEET_ID", "missing"],
      ["GOOGLE_SHEET_NAME", "missing"],
      ["MCP_BEARER_TOKEN", "missing"],
    ]);
  });

  it.each(Object.values(CONFIG_KEYS))("reports %s when it is empty", (key) => {
    const error = configError({ ...validEnv, [key]: "" });

    expect(error.issues).toEqual([
      { key, problem: "missing", detail: "not set" },
    ]);
  });
});

describe("parseConfig with malformed configuration", () => {
  const invalidServiceAccounts: [string, () => unknown][] = [
    ["not JSON", () => `{"private_key": "${pemBody(account.privateKeyPem)}`],
    ["a JSON array", () => "[]"],
    ["a JSON string", () => JSON.stringify("service_account")],
    ["not a string", () => 42],
    [
      "the wrong type",
      () => serviceAccountJson(account, { type: "authorized_user" }),
    ],
    [
      "no client_email",
      () => serviceAccountJson(account, { client_email: undefined }),
    ],
    [
      "a non-service-account email",
      () => serviceAccountJson(account, { client_email: "someone@gmail.com" }),
    ],
    [
      "no private_key",
      () => serviceAccountJson(account, { private_key: undefined }),
    ],
    [
      "a private_key that is not PEM",
      () => serviceAccountJson(account, { private_key: "not a key" }),
    ],
    [
      "a PKCS#1 private key",
      () =>
        serviceAccountJson(account, {
          private_key: account.privateKeyPem.replace(
            /PRIVATE KEY/g,
            "RSA PRIVATE KEY",
          ),
        }),
    ],
    [
      "a private key with invalid base64",
      () =>
        serviceAccountJson(account, {
          private_key: toPem(new Uint8Array(3), "PRIVATE KEY").replace(
            "AAAA",
            "A*AA",
          ),
        }),
    ],
    ["an oversized value", () => "x".repeat(16 * 1024 + 1)],
  ];

  it.each(invalidServiceAccounts)(
    "rejects GOOGLE_SERVICE_ACCOUNT_JSON that is %s",
    (_, value) => {
      const error = configError({
        ...validEnv,
        GOOGLE_SERVICE_ACCOUNT_JSON: value(),
      });

      expect(error.issues).toHaveLength(1);
      expect(error.issues[0]).toMatchObject({
        key: "GOOGLE_SERVICE_ACCOUNT_JSON",
        problem: "invalid",
      });
      expectNoSecrets(error, secrets());
    },
  );

  it.each([
    ["too short", "1AbCdEfGh"],
    ["too long", "a".repeat(129)],
    ["a URL", `https://docs.google.com/spreadsheets/d/${SPREADSHEET_ID}/edit`],
    ["containing spaces", "1AbCdEfGhIjKlMnOpQrSt UvWxYz"],
  ])("rejects GOOGLE_SPREADSHEET_ID that is %s", (_, value) => {
    const error = configError({ ...validEnv, GOOGLE_SPREADSHEET_ID: value });

    expect(error.issues).toEqual([
      expect.objectContaining({
        key: "GOOGLE_SPREADSHEET_ID",
        problem: "invalid",
      }),
    ]);
  });

  it.each([
    ["only spaces", "   "],
    ["over 100 characters", "a".repeat(101)],
    ["containing a line break", "Contacts\n"],
    ["containing a control character", "Con\u0007tacts"],
  ])("rejects GOOGLE_SHEET_NAME that is %s", (_, value) => {
    const error = configError({ ...validEnv, GOOGLE_SHEET_NAME: value });

    expect(error.issues).toEqual([
      expect.objectContaining({ key: "GOOGLE_SHEET_NAME", problem: "invalid" }),
    ]);
  });

  it("accepts a sheet name of exactly 100 printable characters", () => {
    const sheetName = "Contacts ".repeat(11).padEnd(100, "x");
    expect(sheetName).toHaveLength(100);

    expect(
      parseConfig({ ...validEnv, GOOGLE_SHEET_NAME: sheetName }).sheetName,
    ).toBe(sheetName);
  });

  it.each([
    ["31 characters", "a".repeat(31)],
    ["over 512 characters", "a".repeat(513)],
    ["containing a space", `${BEARER_TOKEN} x`],
    ["containing a quote", `${BEARER_TOKEN}"`],
  ])("rejects MCP_BEARER_TOKEN that is %s", (_, value) => {
    const error = configError({ ...validEnv, MCP_BEARER_TOKEN: value });

    expect(error.issues).toEqual([
      expect.objectContaining({ key: "MCP_BEARER_TOKEN", problem: "invalid" }),
    ]);
    expectNoSecrets(error, [value]);
  });

  it("accepts a bearer token of exactly 32 characters", () => {
    const token = "a".repeat(32);

    expect(
      parseConfig({ ...validEnv, MCP_BEARER_TOKEN: token }).mcpBearerToken,
    ).toBe(token);
  });

  it("never puts configured values in the error", () => {
    const badJson = `{"private_key":"${pemBody(account.privateKeyPem)}", oops}`;
    const error = configError({
      GOOGLE_SERVICE_ACCOUNT_JSON: badJson,
      GOOGLE_SPREADSHEET_ID: "short-secret-id",
      GOOGLE_SHEET_NAME: "\u0000hidden-sheet",
      MCP_BEARER_TOKEN: "short-bearer-token-value",
    });

    expect(error.issues).toHaveLength(4);
    expectNoSecrets(error, [
      pemBody(account.privateKeyPem).slice(0, 64),
      "short-secret-id",
      "hidden-sheet",
      "short-bearer-token-value",
    ]);
    expect(error.message).toBe(
      "Invalid configuration: GOOGLE_SERVICE_ACCOUNT_JSON is invalid; " +
        "GOOGLE_SPREADSHEET_ID is invalid; GOOGLE_SHEET_NAME is invalid; " +
        "MCP_BEARER_TOKEN is invalid.",
    );
  });
});

describe("getConfig", () => {
  it("validates once per env object and returns the same result", () => {
    const env = { ...validEnv };

    const first = getConfig(env);
    env["MCP_BEARER_TOKEN"] = "changed-after-first-use";

    expect(getConfig(env)).toBe(first);
  });

  it("does not cache a failure", () => {
    const env: Record<string, unknown> = {
      ...validEnv,
      GOOGLE_SHEET_NAME: undefined,
    };

    expect(() => getConfig(env)).toThrow(ConfigurationError);
    env["GOOGLE_SHEET_NAME"] = "Contacts";

    expect(getConfig(env).sheetName).toBe("Contacts");
  });
});
