import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ContactRepository } from "../../src/application/contacts/contact-repository";
import type {
  AddContactResult,
  ContactWriteCoordinator,
} from "../../src/application/writes/write-coordinator";
import { ConfigurationError } from "../../src/config/config";
import { getWriteCoordinator } from "../../src/coordinator/identity";
import { WriteCoordinator } from "../../src/coordinator/write-coordinator-object";
import {
  type AddContactInput,
  deriveContactId,
  generateRecordVersion,
} from "../../src/domain/contacts";
import {
  createMcpRequestHandler,
  durableObjectContactWriter,
} from "../../src/mcp/handler";
import type { ContactWriter } from "../../src/mcp/contact-writer";
import { ADD_CONTACT_TOOL } from "../../src/mcp/tools/add-contact";
import { ENHANCE_CONTACT_TOOL } from "../../src/mcp/tools/enhance-contact";
import { SEARCH_CONTACTS_TOOL } from "../../src/mcp/tools/search-contacts";
import { GoogleSheetsContactRepository } from "../../src/sheets/google-sheets-contact-repository";
import "../../src/index";
import {
  MemoryJournalStore,
  newCoordinator,
  ScriptedRepository,
} from "../helpers/coordinator";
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

const KEY = "5b0e7c3a-2f4d-4c1e-9a6b-1d2e3f4a5b6c";
const OTHER_KEY = "9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a";

const ADA = testContact(0, {
  name: "Ada Lovelace",
  email: "ada@analytical.example",
  phone: "",
  company: "",
  notes: "Private note: prefers email",
});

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

/** A repository for the read path that fails the test if anything writes. */
function readOnlyRepository(): ContactRepository {
  return {
    findAll: vi.fn(async () => [ADA]),
    findById: vi.fn(async () => null),
    append: vi.fn(async () => {
      throw new Error("the MCP layer must not append");
    }),
    update: vi.fn(async () => {
      throw new Error("the MCP layer must not update");
    }),
  };
}

/** The part of the writer `add_contact` may use. */
type AddWriter = Pick<ContactWriter, "addContact">;

/** The real coordinator logic over an in-memory journal and sheet. */
interface Harness {
  readonly repository: ScriptedRepository;
  readonly journal: MemoryJournalStore;
  readonly coordinator: ContactWriteCoordinator;
  readonly writer: AddWriter & { addContact: ReturnType<typeof vi.fn> };
}

function harness(): Harness {
  const repository = new ScriptedRepository();
  const journal = new MemoryJournalStore();
  const coordinator = newCoordinator(journal, repository);
  const writer = {
    addContact: vi.fn((input: AddContactInput) => coordinator.add(input)),
  };
  return { repository, journal, coordinator, writer };
}

async function connect(
  writer: () => AddWriter,
  era: Era = "modern",
  repository: ContactRepository = readOnlyRepository(),
): Promise<Client> {
  const handle = createMcpRequestHandler({
    contactRepository: () => repository,
    contactWriter: () => ({
      ...writer(),
      enhanceContact: async () => {
        throw new Error("add_contact must not enhance");
      },
    }),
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
    { name: "add-tool-test-client", version: "0.0.0" },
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

function add(client: Client, args: Record<string, unknown>) {
  return client.callTool({ name: ADD_CONTACT_TOOL, arguments: args });
}

type ToolResult = Awaited<ReturnType<Client["callTool"]>>;

function errorOf(result: ToolResult) {
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toBeUndefined();
  const [content] = result.content as { type: string; text: string }[];
  expect(content?.type).toBe("text");
  return JSON.parse(content?.text ?? "") as {
    error: {
      code: string;
      message: string;
      operation_id?: string;
      contact_id?: string;
    };
  };
}

/** The structured content, checked against the text content. */
function structuredOf(result: ToolResult) {
  expect(result.isError).toBeFalsy();
  const [content] = result.content as { type: string; text: string }[];
  expect(JSON.parse(content?.text ?? "")).toEqual(result.structuredContent);
  return result.structuredContent as Record<string, unknown>;
}

function loggedLines(): Record<string, unknown>[] {
  return consoleError.mock.calls.map(
    (call: unknown[]) => JSON.parse(String(call[0])) as Record<string, unknown>,
  );
}

const ADD_GRACE = {
  idempotency_key: KEY,
  name: "  Grace Hopper ",
  email: " Grace@Navy.Example ",
  company: "Compiler Works",
};

describe.each(ERAS)("add_contact discovery (%s)", (era) => {
  it("lists the tool with its input contract, output schema and hints", async () => {
    const client = await connect(() => harness().writer, era);
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === ADD_CONTACT_TOOL);

    expect(tool).toBeDefined();
    expect(tool?.inputSchema).toMatchObject({
      type: "object",
      additionalProperties: false,
      properties: {
        idempotency_key: { type: "string" },
        name: { type: "string" },
        email: { type: "string" },
        phone: { type: "string" },
        company: { type: "string" },
        notes: { type: "string" },
      },
    });
    expect(tool?.inputSchema.required).toEqual(
      expect.arrayContaining(["idempotency_key", "name"]),
    );
    expect(Object.keys(tool?.inputSchema.properties ?? {}).sort()).toEqual([
      "company",
      "email",
      "idempotency_key",
      "name",
      "notes",
      "phone",
    ]);
    expect(tool?.outputSchema?.["type"]).toBe("object");
    expect(JSON.stringify(tool?.outputSchema)).toContain("DUPLICATE_CONTACT");
    expect(tool?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
    });
  });

  it("describes the idempotency lifecycle and duplicate behaviour", async () => {
    const client = await connect(() => harness().writer, era);
    const { tools } = await client.listTools();
    const description =
      tools.find((t) => t.name === ADD_CONTACT_TOOL)?.description ?? "";

    expect(description).toMatch(/one new UUID for each logical add/);
    expect(description).toMatch(
      /same key, with the same values, when retrying/,
    );
    expect(description).toMatch(/Never reuse a key for a different contact/);
    expect(description).toMatch(/Email or phone is required/);
    expect(description).toMatch(/nothing is written and nothing is changed/);
    expect(description).toMatch(
      /do not treat a duplicate result as a saved contact/,
    );
  });

  it("is listed alongside the other CRM tools", async () => {
    const client = await connect(() => harness().writer, era);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      ADD_CONTACT_TOOL,
      ENHANCE_CONTACT_TOOL,
      SEARCH_CONTACTS_TOOL,
    ]);
  });
});

describe.each(ERAS)("add_contact invocation (%s)", (era) => {
  it("creates a contact through the writer and returns it", async () => {
    const h = harness();
    const repository = readOnlyRepository();
    const client = await connect(() => h.writer, era, repository);

    const output = structuredOf(await add(client, ADD_GRACE));

    expect(output).toEqual({
      outcome: "CREATED",
      written: true,
      contact: h.repository.contacts[0],
      operation_id: h.journal.only().operation_id,
    });
    expect(h.repository.contacts[0]).toMatchObject({
      contact_id: deriveContactId(KEY),
      name: "Grace Hopper",
      email: "grace@navy.example",
      phone: "",
      company: "Compiler Works",
      notes: "",
      updated_at: "",
    });
    // The writer received the normalized input; the MCP layer never wrote.
    expect(h.writer.addContact).toHaveBeenCalledExactlyOnceWith({
      idempotency_key: KEY,
      name: "Grace Hopper",
      email: "grace@navy.example",
      phone: "",
      company: "Compiler Works",
      notes: "",
    });
    expect(h.repository.append).toHaveBeenCalledOnce();
    expect(repository.append).not.toHaveBeenCalled();
    expect(repository.findAll).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();
  });

  it("returns an idempotent success for a retry with the same key and writes once", async () => {
    const h = harness();
    const client = await connect(() => h.writer, era);

    const first = structuredOf(await add(client, ADD_GRACE));
    // The same UUID in another letter case is the same key.
    const retry = structuredOf(
      await add(client, { ...ADD_GRACE, idempotency_key: KEY.toUpperCase() }),
    );

    expect(retry).toEqual({
      outcome: "IDEMPOTENT_REPLAY",
      written: false,
      contact: first["contact"],
    });
    expect(h.repository.append).toHaveBeenCalledOnce();
    expect(h.repository.contacts).toHaveLength(1);
  });

  it("returns duplicate candidates and previews as a structured result without writing", async () => {
    const h = harness();
    h.repository.contacts.push(structuredClone(ADA));
    const client = await connect(() => h.writer, era);

    const result = await add(client, {
      idempotency_key: KEY,
      name: "Ada King",
      email: " ADA@Analytical.Example ",
      phone: "+44 20 7946 0000",
    });
    const output = structuredOf(result);

    expect(output).toEqual({
      outcome: "DUPLICATE_CONTACT",
      written: false,
      candidates: [
        {
          contact: ADA,
          record_version: await generateRecordVersion(ADA),
          fields: {
            name: {
              status: "different",
              existing: "Ada Lovelace",
              proposed: "Ada King",
            },
            email: {
              status: "equal",
              existing: ADA.email,
              proposed: "ada@analytical.example",
            },
            phone: {
              status: "missing",
              existing: "",
              proposed: "+44 20 7946 0000",
            },
            company: { status: "not_proposed", existing: "", proposed: "" },
            notes: {
              status: "not_proposed",
              existing: ADA.notes,
              proposed: "",
            },
          },
        },
      ],
    });
    expect(h.repository.append).not.toHaveBeenCalled();
    expect(h.repository.contacts).toEqual([ADA]);
    expect(h.journal.entries.size).toBe(0);
    // A business result, not a failure: nothing is logged.
    expect(consoleError).not.toHaveBeenCalled();
  });

  it.each([
    ["a missing idempotency key", { name: "N", email: "a@b.example" }],
    [
      "a non-UUID idempotency key",
      { idempotency_key: "SECRETVALUE", name: "N", email: "a@b.example" },
    ],
    ["a missing name", { idempotency_key: KEY, email: "a@b.example" }],
    [
      "a blank name",
      { idempotency_key: KEY, name: "   ", email: "a@b.example" },
    ],
    [
      "neither email nor phone",
      { idempotency_key: KEY, name: "SECRETVALUE", company: "SECRETVALUE" },
    ],
    [
      "an invalid email",
      { idempotency_key: KEY, name: "N", email: "SECRETVALUE" },
    ],
    [
      "a name over 200 characters",
      { idempotency_key: KEY, name: "SECRETVALUE".repeat(19), phone: "1" },
    ],
    [
      "notes over 2000 characters",
      {
        idempotency_key: KEY,
        name: "N",
        phone: "1",
        notes: "SECRETVALUE".repeat(182),
      },
    ],
    [
      "a spreadsheet override",
      {
        idempotency_key: KEY,
        name: "N",
        phone: "1",
        spreadsheet_id: "SECRETVALUE",
      },
    ],
    [
      "a worksheet override",
      {
        idempotency_key: KEY,
        name: "N",
        phone: "1",
        sheet_name: "SECRETVALUE",
      },
    ],
    [
      "a server-managed contact_id",
      {
        idempotency_key: KEY,
        name: "N",
        phone: "1",
        contact_id: deriveContactId(OTHER_KEY),
      },
    ],
    [
      "a server-managed created_at",
      {
        idempotency_key: KEY,
        name: "N",
        phone: "1",
        created_at: "2026-01-01T00:00:00.000Z",
      },
    ],
    [
      "a server-managed updated_at",
      {
        idempotency_key: KEY,
        name: "N",
        phone: "1",
        updated_at: "2026-01-01T00:00:00.000Z",
      },
    ],
    [
      "a record_version",
      { idempotency_key: KEY, name: "N", phone: "1", record_version: "x" },
    ],
  ])(
    "rejects %s before the writer, without echoing values",
    async (_case, args) => {
      const h = harness();
      const client = await connect(() => h.writer, era);
      const result = await add(client, args);

      expect(result.isError).toBe(true);
      const [content] = result.content as { type: string; text: string }[];
      expect(content?.text).toMatch(/^Input validation error: /);
      expect(content?.text).not.toContain("SECRETVALUE");
      expect(h.writer.addContact).not.toHaveBeenCalled();
      expect(h.repository.append).not.toHaveBeenCalled();
    },
  );
});

describe("add_contact error mapping", () => {
  it("maps IDEMPOTENCY_CONFLICT to a safe tool error and writes nothing", async () => {
    const h = harness();
    const client = await connect(() => h.writer);
    structuredOf(await add(client, ADD_GRACE));
    consoleError.mockClear();

    const result = await add(client, { ...ADD_GRACE, name: "SECRETVALUE" });

    expect(errorOf(result)).toEqual({
      error: {
        code: "IDEMPOTENCY_CONFLICT",
        message: expect.stringMatching(/Use a new idempotency key/),
        contact_id: deriveContactId(KEY),
      },
    });
    expect(JSON.stringify(result)).not.toContain("SECRETVALUE");
    expect(h.repository.append).toHaveBeenCalledOnce();
    expect(loggedLines()).toEqual([
      {
        event: "tool_error",
        tool: ADD_CONTACT_TOOL,
        code: "IDEMPOTENCY_CONFLICT",
      },
    ]);
  });

  it("maps an ambiguous append to WRITE_UNRESOLVED with its operation ID, then blocks later adds", async () => {
    const h = harness();
    h.repository.appendBehaviours = ["ambiguous-not-applied"];
    const client = await connect(() => h.writer);

    const first = errorOf(await add(client, ADD_GRACE));
    const operationId = h.journal.only().operation_id;
    expect(first).toEqual({
      error: {
        code: "WRITE_UNRESOLVED",
        message: expect.stringMatching(/blocked until an operator resolves/),
        operation_id: operationId,
      },
    });

    const blocked = errorOf(
      await add(client, {
        idempotency_key: OTHER_KEY,
        name: "Someone Else",
        phone: "123",
      }),
    );
    expect(blocked.error.code).toBe("WRITE_UNRESOLVED");
    expect(blocked.error.operation_id).toBeUndefined();
    expect(h.repository.append).toHaveBeenCalledOnce();
    expect(loggedLines()).toEqual([
      {
        event: "tool_error",
        tool: ADD_CONTACT_TOOL,
        code: "WRITE_UNRESOLVED",
        operation_id: operationId,
      },
      { event: "tool_error", tool: ADD_CONTACT_TOOL, code: "WRITE_UNRESOLVED" },
    ]);
  });

  it("maps a failed sheet read to an upstream error without writing", async () => {
    const h = harness();
    h.repository.failReads = true;
    const client = await connect(() => h.writer);

    expect(errorOf(await add(client, ADD_GRACE))).toEqual({
      error: {
        code: "UPSTREAM_UNAVAILABLE",
        message: "The Sheets API is unavailable or returned an error.",
      },
    });
    expect(h.repository.append).not.toHaveBeenCalled();
  });

  it("maps a definite append rejection with its operation ID", async () => {
    const h = harness();
    h.repository.appendBehaviours = ["reject"];
    const client = await connect(() => h.writer);

    expect(errorOf(await add(client, ADD_GRACE)).error).toEqual({
      code: "CONFIGURATION_ERROR",
      message:
        "The server's Google Sheets configuration is missing or invalid.",
      operation_id: h.journal.only().operation_id,
    });
  });

  it.each([
    ["VALIDATION_ERROR", "The tool input is invalid."],
    [
      "CONFIGURATION_ERROR",
      "The server's Google Sheets configuration is missing or invalid.",
    ],
    [
      "SHEET_NOT_FOUND",
      "The configured spreadsheet or worksheet was not found.",
    ],
    [
      "SHEET_SCHEMA_MISMATCH",
      "The worksheet does not match the contact register's contract.",
    ],
    ["UPSTREAM_RATE_LIMITED", "Google rate-limited the Sheets API request."],
    ["UPSTREAM_TIMEOUT", "The Sheets API did not answer in time."],
    [
      "UPSTREAM_UNAVAILABLE",
      "The Sheets API is unavailable or returned an error.",
    ],
    ["INTERNAL_ERROR", "An internal error occurred."],
  ] as const)(
    "maps the coordinator's %s to a fixed message",
    async (code, message) => {
      const writer = {
        addContact: async (): Promise<AddContactResult> => ({
          ok: false,
          code,
        }),
      };
      const client = await connect(() => writer);

      expect(errorOf(await add(client, ADD_GRACE))).toEqual({
        error: { code, message },
      });
      expect(loggedLines()).toEqual([
        { event: "tool_error", tool: ADD_CONTACT_TOOL, code },
      ]);
    },
  );

  it("maps invalid configuration to CONFIGURATION_ERROR without naming values", async () => {
    const client = await connect(() => {
      throw new ConfigurationError([
        { key: "GOOGLE_SPREADSHEET_ID", problem: "invalid", detail: "bad" },
      ]);
    });

    const result = await add(client, ADD_GRACE);
    expect(errorOf(result).error.code).toBe("CONFIGURATION_ERROR");
    expect(JSON.stringify(result)).not.toContain("GOOGLE_SPREADSHEET_ID");
  });

  it("maps a writer failure to INTERNAL_ERROR without its message, contact data or secrets", async () => {
    const writer = {
      addContact: async (): Promise<AddContactResult> => {
        throw new Error(`boom ${ADD_GRACE.email} ${TEST_ACCESS_TOKEN}`);
      },
    };
    const client = await connect(() => writer);

    const result = await add(client, ADD_GRACE);
    expect(errorOf(result)).toEqual({
      error: { code: "INTERNAL_ERROR", message: "An internal error occurred." },
    });
    const logged = JSON.stringify(consoleError.mock.calls);
    for (const text of [JSON.stringify(result), logged]) {
      expect(text).not.toContain("boom");
      expect(text).not.toContain(TEST_ACCESS_TOKEN);
      expect(text).not.toContain("Grace");
      expect(text).not.toMatch(/navy\.example/i);
    }
  });

  it("logs no contact values for any failure", async () => {
    const h = harness();
    h.repository.appendBehaviours = ["ambiguous-not-applied"];
    const client = await connect(() => h.writer);
    await add(client, ADD_GRACE);

    const logged = JSON.stringify(consoleError.mock.calls);
    expect(logged).not.toContain("Grace");
    expect(logged).not.toMatch(/navy\.example/i);
    expect(logged).not.toContain("Compiler Works");
    expect(logged).not.toContain(KEY);
  });
});

describe("add_contact over the coordinator and the Google Sheets adapter", () => {
  it("appends exactly one row to the configured worksheet, and search still reads it", async () => {
    const api = fakeSheetsApi({
      sheets: [{ title: TEST_SHEET_NAME, rows: [HEADER, contactRow(ADA)] }],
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
    const coordinator = newCoordinator(new MemoryJournalStore(), repository);
    const client = await connect(
      () => ({ addContact: (input) => coordinator.add(input) }),
      "modern",
      repository,
    );

    const created = structuredOf(await add(client, ADD_GRACE));
    expect(created["outcome"]).toBe("CREATED");
    expect(api.writes()).toHaveLength(1);
    for (const { url } of api.requests) {
      expect(url).toContain(`/spreadsheets/${TEST_SPREADSHEET_ID}`);
    }

    const found = await client.callTool({
      name: SEARCH_CONTACTS_TOOL,
      arguments: { query: "hopper" },
    });
    expect(found.structuredContent).toEqual({
      contacts: [created["contact"]],
      count: 1,
    });
    // Search used the direct read path: still exactly one write.
    expect(api.writes()).toHaveLength(1);
  });
});

describe("add_contact routing to the write coordinator Durable Object", () => {
  it("forwards every add to the coordinator object for the configured worksheet", async () => {
    const config = {
      spreadsheetId: TEST_SPREADSHEET_ID,
      sheetName: `MCP routing ${crypto.randomUUID()}`,
    };
    const stub = getWriteCoordinator(env.WRITE_COORDINATOR, config);
    const writer = durableObjectContactWriter(env.WRITE_COORDINATOR, config);
    const addContact = vi.spyOn(writer, "addContact");
    const objectAdd = vi.spyOn(WriteCoordinator.prototype, "addContact");
    const client = await connect(() => writer);

    const result = await add(client, ADD_GRACE);

    // The configuration was passed in, so the Worker side never read it: this
    // CONFIGURATION_ERROR comes from inside the object, whose test
    // environment has no Google configuration.
    expect(errorOf(result).error.code).toBe("CONFIGURATION_ERROR");
    expect(addContact).toHaveBeenCalledOnce();
    expect(objectAdd).toHaveBeenCalledOnce();
    const reachedObject = await runInDurableObject(
      stub,
      async (instance, state) => ({
        isCoordinator: instance instanceof WriteCoordinator,
        keys: [...(await state.storage.list()).keys()],
      }),
    );
    expect(reachedObject).toEqual({ isCoordinator: true, keys: [] });
  });
});

describe("add_contact through the Worker entry point", () => {
  const workerFetch = (input: string | URL | Request, init?: RequestInit) =>
    exports.default.fetch(new Request(input, init));

  it.each(ERAS)("is discoverable without configuration (%s)", async (era) => {
    const client = await connectTo(workerFetch, era);
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining([ADD_CONTACT_TOOL, SEARCH_CONTACTS_TOOL]),
    );
  });

  it("fails safely with CONFIGURATION_ERROR when configuration is missing", async () => {
    const client = await connectTo(workerFetch, "modern");
    const result = await add(client, ADD_GRACE);

    expect(errorOf(result)).toEqual({
      error: {
        code: "CONFIGURATION_ERROR",
        message:
          "The server's Google Sheets configuration is missing or invalid.",
      },
    });
    expect(JSON.stringify(result)).not.toContain("Grace");
  });
});
