import { env } from "cloudflare:workers";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import devVarsExample from "../.dev.vars.example?raw";
import { ContactWriteCoordinator } from "../src/application/writes/write-coordinator";
import { getMcpBearerToken } from "../src/config/config";
import { generateRecordVersion } from "../src/domain/contacts";
import { mcpRateLimiter } from "../src/http/rate-limit";
import { handleRequest } from "../src/http/router";
import { MemoryJournalStore, ScriptedRepository } from "./helpers/coordinator";
import {
  createTestServiceAccount,
  serviceAccountJson,
  tokenResponse,
} from "./helpers/google";
import {
  contactRow,
  fakeSheetsApi,
  HEADER,
  TEST_ACCESS_TOKEN,
  TEST_SHEET_NAME,
  TEST_SPREADSHEET_ID,
  testContact,
} from "./helpers/sheets";

const MCP_URL = "http://localhost/mcp";
const TOKEN = "correct-token-Zm9vYmFyYmF6cXV4MDEyMzQ1Njc4OQ";
const ERAS = ["modern", "legacy"] as const;
type Era = (typeof ERAS)[number];

const TOOL_CALLS = {
  search_contacts: { query: "ada" },
  add_contact: {
    idempotency_key: "0f8fad5b-d9cb-469f-a165-70867728950e",
    name: "Grace",
    email: "grace@example.com",
  },
  enhance_contact: {
    contact_id: testContact().contact_id,
    expected_record_version: "0".repeat(64),
    fill_fields: { phone: "555 0100" },
    confirm: true,
  },
};

const CONSOLE = ["log", "info", "warn", "error", "debug", "trace"] as const;
let consoleSpies: ReturnType<typeof vi.spyOn>[];
let googleFetch: ReturnType<typeof vi.fn>;
let getByName: ReturnType<typeof vi.fn>;

beforeEach(() => {
  mcpRateLimiter.reset();
  consoleSpies = CONSOLE.map((method) =>
    vi.spyOn(console, method).mockImplementation(() => undefined),
  );
  googleFetch = vi.fn(async () => new Response(null, { status: 599 }));
  vi.stubGlobal("fetch", googleFetch);
  getByName = vi.fn(() => {
    throw new Error("the coordinator must not be reached");
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function logged(): string {
  return JSON.stringify(consoleSpies.flatMap((spy) => spy.mock.calls));
}

/** The Worker's env with this token and an observed coordinator binding. */
function testEnv(overrides: Record<string, unknown> = {}): Env {
  return {
    ...env,
    MCP_BEARER_TOKEN: TOKEN,
    WRITE_COORDINATOR: { getByName },
    ...overrides,
  } as unknown as Env;
}

function rpc(
  method: string,
  params: Record<string, unknown>,
  authorization?: string,
): Request {
  return new Request(MCP_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(authorization !== undefined && { authorization }),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

async function expectUnauthenticated(response: Response): Promise<void> {
  expect(response.status).toBe(401);
  expect(response.headers.get("www-authenticate")).toBe("Bearer");
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual({
    error: {
      code: "UNAUTHENTICATED",
      message: "A valid bearer token is required.",
    },
  });
}

function expectNothingReached(): void {
  expect(googleFetch).not.toHaveBeenCalled();
  expect(getByName).not.toHaveBeenCalled();
}

describe("rejected credentials", () => {
  const REJECTED: [string, string | undefined][] = [
    ["no header", undefined],
    ["an empty header", ""],
    ["the scheme alone", "Bearer"],
    ["the token without a scheme", TOKEN],
    ["another scheme", `Basic ${TOKEN}`],
    ["a scheme that only starts with Bearer", `Bearerx ${TOKEN}`],
    ["no space after the scheme", `Bearer${TOKEN}`],
    ["extra text after the token", `Bearer ${TOKEN} extra`],
    ["two credentials", `Bearer ${TOKEN}, Bearer ${TOKEN}`],
    ["a quoted token", `Bearer "${TOKEN}"`],
    ["a different token", "Bearer another-token-0123456789012345678901234567"],
    ["a wrong token of equal length", `Bearer ${TOKEN.slice(0, -1)}X`],
    ["a prefix of the token", `Bearer ${TOKEN.slice(0, -1)}`],
    ["the token with a suffix", `Bearer ${TOKEN}A`],
    ["the token in another case", `Bearer ${TOKEN.toUpperCase()}`],
  ];

  it.each(REJECTED)("answers 401 for %s", async (_case, authorization) => {
    const params = { name: "add_contact", arguments: TOOL_CALLS.add_contact };
    await expectUnauthenticated(
      await handleRequest(rpc("tools/call", params, authorization), testEnv()),
    );
    expectNothingReached();
    expect(logged()).toBe("[]");
  });

  it.each(Object.entries(TOOL_CALLS))(
    "rejects a %s call before the repository or coordinator",
    async (name, args) => {
      for (const authorization of [undefined, `Bearer ${TOKEN}A`]) {
        await expectUnauthenticated(
          await handleRequest(
            rpc("tools/call", { name, arguments: args }, authorization),
            testEnv(),
          ),
        );
      }
      expectNothingReached();
    },
  );

  it.each(["initialize", "tools/list", "server/discover"])(
    "rejects %s, so nothing is discoverable",
    async (method) => {
      await expectUnauthenticated(
        await handleRequest(rpc(method, {}), testEnv()),
      );
    },
  );

  it.each(["GET", "DELETE", "OPTIONS", "PUT"])(
    "rejects %s before method handling",
    async (method) => {
      await expectUnauthenticated(
        await handleRequest(new Request(MCP_URL, { method }), testEnv()),
      );
    },
  );

  it("does not accept the token in the URL", async () => {
    const request = new Request(`${MCP_URL}?access_token=${TOKEN}`, {
      method: "POST",
    });
    await expectUnauthenticated(await handleRequest(request, testEnv()));
  });
});

describe("token comparison", () => {
  it("compares fixed-length digests with timingSafeEqual", async () => {
    const compare = vi.spyOn(crypto.subtle, "timingSafeEqual");
    for (const token of ["x", TOKEN]) {
      await handleRequest(rpc("ping", {}, `Bearer ${token}`), testEnv());
    }

    expect(compare).toHaveBeenCalledTimes(2);
    for (const digests of compare.mock.calls) {
      expect(digests.map((d) => d.byteLength)).toEqual([32, 32]);
    }
  });
});

describe("missing or invalid MCP_BEARER_TOKEN", () => {
  it.each([
    ["unset", undefined, "missing"],
    ["empty", "", "missing"],
    ["too short", "short-token", "invalid"],
    ["containing spaces", `${TOKEN} ${TOKEN}`, "invalid"],
    ["not a string", 12345, "invalid"],
  ])("rejects every request when it is %s", async (_case, value, problem) => {
    const credentials = [undefined, "Bearer ", `Bearer ${value}`];
    for (const authorization of credentials) {
      const response = await handleRequest(
        rpc("tools/list", {}, authorization),
        testEnv({ MCP_BEARER_TOKEN: value }),
      );
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({
        error: {
          code: "CONFIGURATION_ERROR",
          message: "The server's configuration is missing or invalid.",
        },
      });
    }

    expectNothingReached();
    const lines = consoleSpies.flatMap((spy) => spy.mock.calls);
    expect(lines).toHaveLength(credentials.length);
    expect(JSON.parse(String(lines[0]?.[0]))).toEqual({
      event: "authentication_unavailable",
      code: "CONFIGURATION_ERROR",
      issues: [{ key: "MCP_BEARER_TOKEN", problem }],
    });
    if (value) {
      expect(logged()).not.toContain(String(value));
    }
  });

  it("does not accept the placeholder in .dev.vars.example", () => {
    const placeholder = /^MCP_BEARER_TOKEN=(.*)$/m.exec(devVarsExample)?.[1];
    expect(placeholder).toBeTruthy();
    expect(() => getMcpBearerToken({ MCP_BEARER_TOKEN: placeholder })).toThrow(
      "MCP_BEARER_TOKEN is invalid.",
    );
  });

  it("keeps GET /health available", async () => {
    const response = await handleRequest(
      new Request("http://localhost/health"),
      testEnv({ MCP_BEARER_TOKEN: "" }),
    );
    expect(response.status).toBe(200);
  });
});

describe.each(ERAS)("the correct token (%s)", (era: Era) => {
  it("discovers and invokes all three tools", async () => {
    const ada = testContact(0, { name: "Ada Lovelace" });
    const sheets = fakeSheetsApi({
      sheets: [{ title: TEST_SHEET_NAME, rows: [HEADER, contactRow(ada)] }],
    });
    googleFetch.mockImplementation(async (url: string, init: RequestInit) =>
      url.startsWith("https://oauth2.googleapis.com/")
        ? tokenResponse(TEST_ACCESS_TOKEN)
        : sheets.fetch(url, init),
    );
    const repository = new ScriptedRepository();
    repository.contacts.push(ada);
    const coordinator = new ContactWriteCoordinator({
      journal: new MemoryJournalStore(),
      repository,
    });
    getByName.mockReturnValue({
      addContact: coordinator.add.bind(coordinator),
      enhanceContact: coordinator.enhance.bind(coordinator),
    });
    const configured = testEnv({
      GOOGLE_SERVICE_ACCOUNT_JSON: serviceAccountJson(
        await createTestServiceAccount(),
      ),
      GOOGLE_SPREADSHEET_ID: TEST_SPREADSHEET_ID,
      GOOGLE_SHEET_NAME: TEST_SHEET_NAME,
    });

    const responses: Response[] = [];
    const client = new Client(
      { name: "auth-test-client", version: "0.0.0" },
      era === "modern"
        ? { versionNegotiation: { mode: { pin: "2026-07-28" } } }
        : undefined,
    );
    await client.connect(
      new StreamableHTTPClientTransport(new URL(MCP_URL), {
        requestInit: { headers: { authorization: `Bearer ${TOKEN}` } },
        fetch: async (input, init) => {
          const response = await handleRequest(
            new Request(input, init),
            configured,
          );
          responses.push(response.clone());
          return response;
        },
      }),
    );
    expect(client.getProtocolEra()).toBe(era);

    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual(
      Object.keys(TOOL_CALLS).sort(),
    );

    const search = await client.callTool({
      name: "search_contacts",
      arguments: TOOL_CALLS.search_contacts,
    });
    expect(search.structuredContent).toEqual({ contacts: [ada], count: 1 });

    const add = await client.callTool({
      name: "add_contact",
      arguments: {
        ...TOOL_CALLS.add_contact,
        idempotency_key: "7c9e6679-7425-40de-944b-e07fc1f90ae7",
      },
    });
    expect(add.isError).toBeFalsy();
    expect(repository.append).toHaveBeenCalledOnce();

    const enhance = await client.callTool({
      name: "enhance_contact",
      arguments: {
        ...TOOL_CALLS.enhance_contact,
        expected_record_version: await generateRecordVersion(ada),
      },
    });
    expect(enhance.isError).toBeFalsy();
    expect(repository.update).toHaveBeenCalledOnce();
    await client.close();

    const texts = await Promise.all(responses.map((r) => r.text()));
    const headers = responses.map((r) => JSON.stringify([...r.headers]));
    expect([...texts, ...headers, logged()].join("\n")).not.toContain(TOKEN);
  });

  it("does not expose the token when a tool fails", async () => {
    const response = await handleRequest(
      rpc(
        "tools/call",
        { name: "search_contacts", arguments: { query: "ada" } },
        `Bearer ${TOKEN}`,
      ),
      testEnv(),
    );
    expect(await response.text()).toContain("CONFIGURATION_ERROR");
    expect(logged()).toContain("tool_error");
    expect(logged()).not.toContain(TOKEN);
  });
});

it("accepts the scheme in any case", async () => {
  const response = await handleRequest(
    rpc("tools/list", {}, `bEARER ${TOKEN}`),
    testEnv(),
  );
  expect(response.status).toBe(200);
});
