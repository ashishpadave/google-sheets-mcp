import { exports } from "cloudflare:workers";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type ContactRepository,
  ContactRepositoryError,
} from "../../src/application/contacts/contact-repository";
import type { Contact } from "../../src/domain/contacts";
import { createMcpRequestHandler } from "../../src/mcp/handler";
import { SEARCH_CONTACTS_TOOL } from "../../src/mcp/tools/search-contacts";
import { GoogleSheetsContactRepository } from "../../src/sheets/google-sheets-contact-repository";
import { ConfigurationError } from "../../src/config/config";
import {
  contactRow,
  fakeSheetsApi,
  HEADER,
  TEST_ACCESS_TOKEN,
  TEST_SHEET_NAME,
  TEST_SPREADSHEET_ID,
  testContact,
  testTokenProvider,
} from "../helpers/sheets";

const MCP_URL = "http://localhost/mcp";
const MODERN_REVISION = "2026-07-28";

const ADA = testContact(0, {
  name: "Ada Lovelace",
  email: "ada@analytical.example",
  company: "Analytical Engines Ltd",
  notes: "Private note: prefers email",
});
const GRACE = testContact(1, {
  name: "Grace Hopper",
  email: "grace@navy.example",
  company: "Compiler Works",
});
const CONTACTS = [ADA, GRACE];

type Era = "modern" | "legacy";
const ERAS: Era[] = ["modern", "legacy"];

const openClients: Client[] = [];
let consoleError: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(async () => {
  await Promise.all(openClients.splice(0).map((client) => client.close()));
  vi.restoreAllMocks();
});

function memoryRepository(
  findAll: () => Promise<Contact[]> = async () => CONTACTS,
): ContactRepository {
  return {
    findAll: vi.fn(findAll),
    findById: vi.fn(async () => null),
    append: vi.fn(async () => {
      throw new Error("search must not write");
    }),
    update: vi.fn(async () => {
      throw new Error("search must not write");
    }),
  };
}

/** A client connected to a handler serving `repository`. */
async function connect(
  repository: () => ContactRepository,
  era: Era = "modern",
): Promise<Client> {
  const handle = createMcpRequestHandler({
    contactRepository: repository,
    contactWriter: () => {
      throw new Error("search must not use the write coordinator");
    },
  });
  return connectTo((input, init) => handle(new Request(input, init)), era);
}

async function connectTo(
  fetch: (
    input: string | URL | Request,
    init?: RequestInit,
  ) => Promise<Response>,
  era: Era,
): Promise<Client> {
  const client = new Client(
    { name: "search-tool-test-client", version: "0.0.0" },
    era === "modern"
      ? { versionNegotiation: { mode: { pin: MODERN_REVISION } } }
      : undefined,
  );
  await client.connect(
    new StreamableHTTPClientTransport(new URL(MCP_URL), { fetch }),
  );
  expect(client.getProtocolEra()).toBe(era);
  openClients.push(client);
  return client;
}

function errorOf(result: Awaited<ReturnType<Client["callTool"]>>) {
  expect(result.isError).toBe(true);
  const [content] = result.content as { type: string; text: string }[];
  expect(content?.type).toBe("text");
  return JSON.parse(content?.text ?? "") as {
    error: { code: string; message: string };
  };
}

describe.each(ERAS)("search_contacts discovery (%s)", (era) => {
  it("lists the tool with its schemas, description and read-only hint", async () => {
    const client = await connect(() => memoryRepository(), era);
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === SEARCH_CONTACTS_TOOL);

    expect(tool).toBeDefined();
    expect(tool?.description).toMatch(/name, email, phone or company/);
    expect(tool?.description).toMatch(/Notes are not searched/);
    expect(tool?.description).toMatch(/20 by default, 100 at most/);
    expect(tool?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
    });
    expect(tool?.inputSchema).toMatchObject({
      type: "object",
      required: ["query"],
      additionalProperties: false,
      properties: {
        query: { type: "string", minLength: 1 },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
      },
    });
    expect(Object.keys(tool?.inputSchema.properties ?? {}).sort()).toEqual([
      "limit",
      "query",
    ]);
    expect(tool?.outputSchema).toMatchObject({
      type: "object",
      required: ["contacts", "count"],
    });
  });
});

describe.each(ERAS)("search_contacts invocation (%s)", (era) => {
  it("returns matching contacts and their count as structured content", async () => {
    const client = await connect(() => memoryRepository(), era);
    const result = await client.callTool({
      name: SEARCH_CONTACTS_TOOL,
      arguments: { query: "  LOVELACE " },
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({ contacts: [ADA], count: 1 });
    const [content] = result.content as { type: string; text: string }[];
    expect(JSON.parse(content?.text ?? "")).toEqual({
      contacts: [ADA],
      count: 1,
    });
  });

  it("returns a valid empty result for no matches", async () => {
    const client = await connect(() => memoryRepository(), era);
    const result = await client.callTool({
      name: SEARCH_CONTACTS_TOOL,
      arguments: { query: "nobody" },
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({ contacts: [], count: 0 });
  });

  it("applies the caller's limit", async () => {
    const client = await connect(() => memoryRepository(), era);
    const result = await client.callTool({
      name: SEARCH_CONTACTS_TOOL,
      arguments: { query: "example", limit: 1 },
    });

    expect(result.structuredContent).toEqual({ contacts: [ADA], count: 1 });
  });

  it.each([
    ["an empty query", { query: "   " }],
    ["a query over 200 characters", { query: "QUERYVALUE".repeat(21) }],
    ["a limit over 100", { query: "a", limit: 101 }],
    ["a limit of 0", { query: "a", limit: 0 }],
    ["a missing query", {}],
    ["a spreadsheet override", { query: "a", spreadsheet_id: "OVERRIDEVALUE" }],
  ])("rejects %s without reading or echoing values", async (_case, args) => {
    const repository = memoryRepository();
    const client = await connect(() => repository, era);
    const result = await client.callTool({
      name: SEARCH_CONTACTS_TOOL,
      arguments: args,
    });

    expect(result.isError).toBe(true);
    const [content] = result.content as { type: string; text: string }[];
    expect(content?.text).toMatch(/^Input validation error: /);
    expect(content?.text).not.toContain("QUERYVALUE");
    expect(content?.text).not.toContain("OVERRIDEVALUE");
    expect(repository.findAll).not.toHaveBeenCalled();
  });
});

describe("search_contacts errors", () => {
  it.each([
    ["CAPACITY_EXCEEDED", "SHEET_SCHEMA_MISMATCH"],
    ["INVALID_CONTACT_ROW", "SHEET_SCHEMA_MISMATCH"],
    ["DUPLICATE_CONTACT_ID", "SHEET_SCHEMA_MISMATCH"],
    ["HEADER_MISMATCH", "SHEET_SCHEMA_MISMATCH"],
    ["WORKSHEET_NOT_FOUND", "SHEET_NOT_FOUND"],
    ["ACCESS_DENIED", "CONFIGURATION_ERROR"],
    ["RATE_LIMITED", "UPSTREAM_RATE_LIMITED"],
    ["REQUEST_TIMEOUT", "UPSTREAM_TIMEOUT"],
    ["SERVER_ERROR", "UPSTREAM_UNAVAILABLE"],
  ] as const)("maps repository %s to a %s tool error", async (reason, code) => {
    const failure = new ContactRepositoryError(reason, {
      cause: new Error(`raw google body ${TEST_ACCESS_TOKEN}`),
    });
    const client = await connect(() =>
      memoryRepository(async () => {
        throw failure;
      }),
    );
    const result = await client.callTool({
      name: SEARCH_CONTACTS_TOOL,
      arguments: { query: "ada" },
    });

    expect(errorOf(result)).toEqual({
      error: { code, message: failure.message },
    });
    expect(result.structuredContent).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain(TEST_ACCESS_TOKEN);
    expect(consoleError).toHaveBeenCalledOnce();
    expect(JSON.parse(String(consoleError.mock.calls[0]?.[0]))).toEqual({
      event: "tool_error",
      tool: SEARCH_CONTACTS_TOOL,
      code,
      reason,
    });
  });

  it("maps invalid configuration to CONFIGURATION_ERROR without naming values", async () => {
    const client = await connect(() => {
      throw new ConfigurationError([
        { key: "GOOGLE_SPREADSHEET_ID", problem: "invalid", detail: "bad" },
      ]);
    });
    const result = await client.callTool({
      name: SEARCH_CONTACTS_TOOL,
      arguments: { query: "ada" },
    });

    expect(errorOf(result).error.code).toBe("CONFIGURATION_ERROR");
    expect(JSON.stringify(result)).not.toContain("GOOGLE_SPREADSHEET_ID");
  });

  it("maps an unexpected error to INTERNAL_ERROR without its message or stack", async () => {
    const client = await connect(() =>
      memoryRepository(async () => {
        throw new Error(`boom ${ADA.email} ${TEST_ACCESS_TOKEN}`);
      }),
    );
    const result = await client.callTool({
      name: SEARCH_CONTACTS_TOOL,
      arguments: { query: "ada" },
    });

    expect(errorOf(result)).toEqual({
      error: { code: "INTERNAL_ERROR", message: "An internal error occurred." },
    });
    const logged = JSON.stringify(consoleError.mock.calls);
    for (const text of [JSON.stringify(result), logged]) {
      expect(text).not.toContain(ADA.email);
      expect(text).not.toContain(TEST_ACCESS_TOKEN);
      expect(text).not.toContain("boom");
    }
  });
});

describe("search_contacts over the Google Sheets adapter", () => {
  function sheetsBackedClient(rows: (string | number | boolean)[][]) {
    const api = fakeSheetsApi({
      sheets: [{ title: TEST_SHEET_NAME, rows }],
    });
    const repository = new GoogleSheetsContactRepository({
      config: {
        spreadsheetId: TEST_SPREADSHEET_ID,
        sheetName: TEST_SHEET_NAME,
      },
      tokenProvider: testTokenProvider(),
      fetch: api.fetch,
      sleep: async () => undefined,
    });
    return { api, connecting: connect(() => repository) };
  }

  it("searches the configured worksheet with reads only", async () => {
    const { api, connecting } = sheetsBackedClient([
      HEADER,
      contactRow(ADA),
      contactRow(GRACE),
    ]);
    const client = await connecting;
    const result = await client.callTool({
      name: SEARCH_CONTACTS_TOOL,
      arguments: { query: "hopper" },
    });

    expect(result.structuredContent).toEqual({ contacts: [GRACE], count: 1 });
    expect(api.requests.length).toBeGreaterThan(0);
    expect(api.writes()).toEqual([]);
    for (const { url } of api.requests) {
      expect(url).toContain(`/spreadsheets/${TEST_SPREADSHEET_ID}`);
    }
  });

  it("reports an over-capacity worksheet instead of truncating", async () => {
    const rows = [HEADER];
    for (let n = 0; n <= 5_000; n++) {
      rows.push(contactRow(testContact(n + 10)));
    }
    const { api, connecting } = sheetsBackedClient(rows);
    const client = await connecting;
    const result = await client.callTool({
      name: SEARCH_CONTACTS_TOOL,
      arguments: { query: "test person" },
    });

    expect(errorOf(result).error.code).toBe("SHEET_SCHEMA_MISMATCH");
    expect(api.writes()).toEqual([]);
  });

  it("reports a header mismatch as a safe error", async () => {
    const { connecting } = sheetsBackedClient([
      ["contact_id", "name", "email"],
      contactRow(ADA),
    ]);
    const client = await connecting;
    const result = await client.callTool({
      name: SEARCH_CONTACTS_TOOL,
      arguments: { query: "ada" },
    });

    const { error } = errorOf(result);
    expect(error.code).toBe("SHEET_SCHEMA_MISMATCH");
    expect(JSON.stringify(result)).not.toContain(ADA.email);
  });
});

describe("search_contacts through the Worker entry point", () => {
  const workerFetch = (input: string | URL | Request, init?: RequestInit) =>
    exports.default.fetch(new Request(input, init));

  it.each(ERAS)("is discoverable without configuration (%s)", async (era) => {
    const client = await connectTo(workerFetch, era);
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toContain(SEARCH_CONTACTS_TOOL);
  });

  it("fails safely with CONFIGURATION_ERROR when configuration is missing", async () => {
    // The test Worker has no Google configuration bindings.
    const client = await connectTo(workerFetch, "modern");
    const result = await client.callTool({
      name: SEARCH_CONTACTS_TOOL,
      arguments: { query: "ada" },
    });

    expect(errorOf(result)).toEqual({
      error: {
        code: "CONFIGURATION_ERROR",
        message:
          "The server's Google Sheets configuration is missing or invalid.",
      },
    });
  });
});
