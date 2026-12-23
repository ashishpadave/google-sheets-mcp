/**
 * The `enhance_contact` MCP tool (issue #44), through the MCP client and the
 * Streamable HTTP handler. The enhancement rules themselves are covered by
 * `test/application/enhance-coordinator.test.ts`; these tests cover
 * discovery, input rejection, delegation and result mapping.
 */
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ContactRepository } from "../../src/application/contacts/contact-repository";
import type { EnhanceContactResult } from "../../src/application/writes/write-coordinator";
import { ConfigurationError } from "../../src/config/config";
import { getWriteCoordinator } from "../../src/coordinator/identity";
import { WriteCoordinator } from "../../src/coordinator/write-coordinator-object";
import {
  type Contact,
  type EnhanceContactInput,
  generateRecordVersion,
} from "../../src/domain/contacts";
import type { ContactWriter } from "../../src/mcp/contact-writer";
import {
  createMcpRequestHandler,
  durableObjectContactWriter,
} from "../../src/mcp/handler";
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

/** Blank phone and company; populated name, email and notes. */
const ADA = testContact(0, {
  name: "Ada Lovelace",
  email: "ada@analytical.example",
  phone: "",
  company: "",
  notes: "Private note: prefers email",
});
const GRACE = testContact(1, {
  name: "Grace Hopper",
  email: "grace@navy.example",
});
const ADA_VERSION = await generateRecordVersion(ADA);

/** Every contact value that must stay out of errors and logs. */
const PRIVATE_VALUES = [
  "Lovelace",
  "analytical.example",
  "prefers email",
  "Hopper",
  "navy.example",
  "SECRETVALUE",
  TEST_ACCESS_TOKEN,
  TEST_SPREADSHEET_ID,
];

type Era = "modern" | "legacy";
const ERAS: Era[] = ["modern", "legacy"];
type EnhanceWriter = Pick<ContactWriter, "enhanceContact">;

const openClients: Client[] = [];
let consoleError: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(async () => {
  await Promise.all(openClients.splice(0).map((client) => client.close()));
  vi.restoreAllMocks();
});

/** The Worker-side repository: any use by `enhance_contact` is a bug. */
function untouchableRepository() {
  const fail = async (): Promise<never> => {
    throw new Error("enhance_contact must not use the repository");
  };
  return {
    findAll: vi.fn(fail),
    findById: vi.fn(fail),
    append: vi.fn(fail),
    update: vi.fn(fail),
  } satisfies ContactRepository;
}

/** The real coordinator logic over an in-memory journal and sheet. */
function harness(contacts: Contact[] = [ADA, GRACE]) {
  const repository = new ScriptedRepository();
  repository.contacts.push(...structuredClone(contacts));
  const journal = new MemoryJournalStore();
  const coordinator = newCoordinator(journal, repository);
  const writer = {
    enhanceContact: vi.fn((input: EnhanceContactInput) =>
      coordinator.enhance(input),
    ),
  };
  return {
    repository,
    journal,
    writer,
    expectUntouched: () => {
      expect(repository.contacts).toEqual(contacts);
      expect(repository.update).not.toHaveBeenCalled();
      expect(repository.append).not.toHaveBeenCalled();
      expect(journal.puts).toEqual([]);
    },
  };
}

async function connect(
  writer: () => EnhanceWriter,
  era: Era = "modern",
  repository: ContactRepository = untouchableRepository(),
): Promise<Client> {
  const handle = createMcpRequestHandler({
    contactRepository: () => repository,
    contactWriter: () => ({
      ...writer(),
      addContact: async () => {
        throw new Error("enhance_contact must not add");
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
    { name: "enhance-tool-test-client", version: "0.0.0" },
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

function enhance(client: Client, args: Record<string, unknown>) {
  return client.callTool({ name: ENHANCE_CONTACT_TOOL, arguments: args });
}

type ToolResult = Awaited<ReturnType<Client["callTool"]>>;

function textOf(result: ToolResult): string {
  const [content] = result.content as { type: string; text: string }[];
  expect(content?.type).toBe("text");
  return content?.text ?? "";
}

function errorOf(result: ToolResult): Record<string, unknown> {
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toBeUndefined();
  const body = JSON.parse(textOf(result)) as {
    error: Record<string, unknown>;
  };
  expect(Object.keys(body)).toEqual(["error"]);
  return body.error;
}

/** The structured content, checked against the text content. */
function structuredOf(result: ToolResult): Record<string, unknown> {
  expect(result.isError).toBeFalsy();
  expect(JSON.parse(textOf(result))).toEqual(result.structuredContent);
  return result.structuredContent as Record<string, unknown>;
}

function loggedLines(): Record<string, unknown>[] {
  return consoleError.mock.calls.map(
    (call: unknown[]) => JSON.parse(String(call[0])) as Record<string, unknown>,
  );
}

/** Neither the result nor any log line holds a private value. */
function expectNoLeak(result: ToolResult): void {
  const logged = JSON.stringify(consoleError.mock.calls);
  for (const text of [JSON.stringify(result), logged]) {
    for (const value of PRIVATE_VALUES) {
      expect(text).not.toContain(value);
    }
  }
}

const BASE = {
  contact_id: ADA.contact_id,
  expected_record_version: ADA_VERSION,
  confirm: true,
};
const FILL_PHONE = { ...BASE, fill_fields: { phone: "+44 20 7946 0000" } };

describe.each(ERAS)("enhance_contact discovery (%s)", (era) => {
  async function discover() {
    const client = await connect(() => harness().writer, era);
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === ENHANCE_CONTACT_TOOL);
    return { tools, tool };
  }

  it("lists the three CRM tools", async () => {
    const { tools } = await discover();
    expect(tools.map((t) => t.name).sort()).toEqual([
      ADD_CONTACT_TOOL,
      ENHANCE_CONTACT_TOOL,
      SEARCH_CONTACTS_TOOL,
    ]);
  });

  it("publishes the canonical input contract, output schema and hints", async () => {
    const { tool } = await discover();
    const editable = {
      type: "object",
      additionalProperties: false,
      properties: {
        name: { type: "string" },
        email: { type: "string" },
        phone: { type: "string" },
        company: { type: "string" },
        notes: { type: "string" },
      },
    };
    expect(tool?.inputSchema).toMatchObject({
      type: "object",
      additionalProperties: false,
      properties: {
        contact_id: { type: "string" },
        expected_record_version: { type: "string" },
        fill_fields: editable,
        replace_fields: editable,
        confirm: { const: true },
      },
    });
    expect(Object.keys(tool?.inputSchema.properties ?? {}).sort()).toEqual([
      "confirm",
      "contact_id",
      "expected_record_version",
      "fill_fields",
      "replace_fields",
    ]);
    expect([...(tool?.inputSchema.required ?? [])].sort()).toEqual([
      "confirm",
      "contact_id",
      "expected_record_version",
    ]);
    expect(tool?.outputSchema?.["type"]).toBe("object");
    expect(JSON.stringify(tool?.outputSchema)).toContain("changed_fields");
    expect(tool?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
    });
  });

  it("describes confirmation, replacement and stale previews without claiming proof of consent", async () => {
    const { tool } = await discover();
    const description = tool?.description ?? "";
    expect(description).toMatch(/every exact change/);
    expect(description).toMatch(/obtain their explicit approval/);
    expect(description).toMatch(/If the user declines .* do not call/);
    expect(description).toMatch(/server cannot verify that a person approved/);
    expect(description).toMatch(/fill_fields .* never overwrites a value/);
    expect(description).toMatch(/only if the user explicitly chose to replace/);
    expect(description).toMatch(/STALE_CONTACT .* fresh preview/);
  });
});

describe.each(ERAS)("enhance_contact invocation (%s)", (era) => {
  it("applies fills and replacements through the writer and returns the updated contact and changed fields", async () => {
    const h = harness();
    const repository = untouchableRepository();
    const client = await connect(() => h.writer, era, repository);

    const output = structuredOf(
      await enhance(client, {
        ...BASE,
        // Equal to the current name: requested, but not a change.
        fill_fields: { name: "Ada Lovelace", phone: " +44 20 7946 0000 " },
        replace_fields: { email: " Ada@New.Example " },
      }),
    );

    const stored = h.repository.contacts[0];
    expect(output).toEqual({
      outcome: "ENHANCED",
      written: true,
      contact: stored,
      changed_fields: ["email", "phone"],
      operation_id: h.journal.only().operation_id,
    });
    expect(stored).toEqual({
      ...ADA,
      email: "ada@new.example",
      phone: "+44 20 7946 0000",
      updated_at: expect.stringMatching(/Z$/),
    });
    // The writer received the normalized input; the MCP layer touched nothing.
    expect(h.writer.enhanceContact).toHaveBeenCalledExactlyOnceWith({
      ...BASE,
      fill_fields: { name: "Ada Lovelace", phone: "+44 20 7946 0000" },
      replace_fields: { email: "ada@new.example" },
    });
    expect(h.repository.update).toHaveBeenCalledOnce();
    for (const method of Object.values(repository)) {
      expect(method).not.toHaveBeenCalled();
    }
    expect(consoleError).not.toHaveBeenCalled();
  });

  it("returns DUPLICATE_CONTACT with the matching contacts and writes nothing", async () => {
    const h = harness();
    const client = await connect(() => h.writer, era);

    const output = structuredOf(
      await enhance(client, {
        ...BASE,
        replace_fields: { email: " GRACE@Navy.Example " },
      }),
    );

    expect(output).toEqual({
      outcome: "DUPLICATE_CONTACT",
      written: false,
      candidates: [
        {
          contact: GRACE,
          record_version: await generateRecordVersion(GRACE),
          fields: expect.objectContaining({
            email: {
              status: "equal",
              existing: GRACE.email,
              proposed: GRACE.email,
            },
          }),
        },
      ],
    });
    h.expectUntouched();
    // A business result, not a failure: nothing is logged.
    expect(consoleError).not.toHaveBeenCalled();
  });

  const { confirm: _confirm, ...withoutConfirm } = FILL_PHONE;
  const { contact_id: _id, ...withoutId } = FILL_PHONE;
  const { expected_record_version: _version, ...withoutVersion } = FILL_PHONE;
  it.each<[string, Record<string, unknown>]>([
    ["a missing confirmation", withoutConfirm],
    ["confirm: false", { ...FILL_PHONE, confirm: false }],
    ['confirm: "true"', { ...FILL_PHONE, confirm: "true" }],
    ["a missing contact_id", withoutId],
    ["a non-UUID contact_id", { ...FILL_PHONE, contact_id: "SECRETVALUE" }],
    ["a missing expected_record_version", withoutVersion],
    [
      "a malformed expected_record_version",
      { ...FILL_PHONE, expected_record_version: "SECRETVALUE" },
    ],
    ["no field collection", BASE],
    ["an empty field collection", { ...BASE, fill_fields: {} }],
    ["a blank value", { ...BASE, replace_fields: { notes: "  " } }],
    ["an invalid email", { ...BASE, fill_fields: { email: "SECRETVALUE" } }],
    [
      "a field in both collections",
      {
        ...BASE,
        fill_fields: { phone: "SECRETVALUE" },
        replace_fields: { phone: "SECRETVALUE" },
      },
    ],
    [
      "a spreadsheet override",
      { ...FILL_PHONE, spreadsheet_id: "SECRETVALUE" },
    ],
    ["a worksheet override", { ...FILL_PHONE, sheet_name: "SECRETVALUE" }],
    ["a top-level updated_at", { ...FILL_PHONE, updated_at: "SECRETVALUE" }],
    ...["contact_id", "created_at", "updated_at", "record_version"].map(
      (key): [string, Record<string, unknown>] => [
        `a server-managed ${key} as a field`,
        { ...BASE, replace_fields: { notes: "N", [key]: "SECRETVALUE" } },
      ],
    ),
  ])(
    "rejects %s before the writer, without echoing values",
    async (_case, args) => {
      const h = harness();
      const client = await connect(() => h.writer, era);
      const result = await enhance(client, args);

      expect(result.isError).toBe(true);
      expect(textOf(result)).toMatch(/^Input validation error: /);
      expect(textOf(result)).not.toContain("SECRETVALUE");
      expect(h.writer.enhanceContact).not.toHaveBeenCalled();
      h.expectUntouched();
    },
  );
});

describe("enhance_contact error mapping", () => {
  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    [
      "a stale preview",
      { ...FILL_PHONE, expected_record_version: "0".repeat(64) },
      {
        code: "STALE_CONTACT",
        message: expect.stringMatching(/Nothing was written.*fresh preview/),
      },
    ],
    [
      "a missing target",
      { ...FILL_PHONE, contact_id: testContact(2).contact_id },
      { code: "CONTACT_NOT_FOUND", message: "No contact has that ID." },
    ],
    [
      "no effective change",
      { ...BASE, replace_fields: { name: ADA.name } },
      {
        code: "NO_EFFECTIVE_CHANGES",
        message: expect.stringMatching(/Nothing was written/),
      },
    ],
    [
      "a fill of populated fields",
      {
        ...BASE,
        fill_fields: { name: "SECRETVALUE", notes: "SECRETVALUE", phone: "1" },
      },
      {
        code: "FILL_TARGET_POPULATED",
        message: expect.stringMatching(/Nothing was written/),
        fields: ["name", "notes"],
      },
    ],
    [
      "a replacement of blank fields",
      { ...BASE, replace_fields: { company: "SECRETVALUE" } },
      {
        code: "REPLACE_TARGET_BLANK",
        message: expect.stringMatching(/Nothing was written/),
        fields: ["company"],
      },
    ],
  ])(
    "maps %s to a safe tool error and writes nothing",
    async (_case, args, error) => {
      const h = harness();
      const client = await connect(() => h.writer);

      const result = await enhance(client, args);

      expect(errorOf(result)).toEqual(error);
      h.expectUntouched();
      expectNoLeak(result);
      expect(loggedLines()).toEqual([
        {
          event: "tool_error",
          tool: ENHANCE_CONTACT_TOOL,
          code: error["code"],
        },
      ]);
    },
  );

  it("rejects a preview that a manual edit made stale without touching updated_at", async () => {
    const h = harness();
    const client = await connect(() => h.writer);
    (h.repository.contacts[0] as Contact).notes = "Edited in the sheet";

    const result = await enhance(client, FILL_PHONE);

    expect(errorOf(result)["code"]).toBe("STALE_CONTACT");
    expect(h.repository.update).not.toHaveBeenCalled();
  });

  it("maps an ambiguous update to WRITE_UNRESOLVED with its operation ID, then blocks later enhancements", async () => {
    const h = harness();
    h.repository.updateBehaviours = ["ambiguous-not-applied"];
    const client = await connect(() => h.writer);

    const first = await enhance(client, FILL_PHONE);
    const operationId = h.journal.only().operation_id;
    const message = errorOf(first)["message"];
    expect(errorOf(first)).toEqual({
      code: "WRITE_UNRESOLVED",
      message: expect.stringMatching(/blocked until an operator resolves/),
      operation_id: operationId,
    });
    expect(message).not.toMatch(/idempotency key|this add/);

    const blocked = await enhance(client, FILL_PHONE);
    expect(errorOf(blocked)).toEqual({ code: "WRITE_UNRESOLVED", message });
    expect(h.repository.update).toHaveBeenCalledOnce();
    expectNoLeak(first);
    expectNoLeak(blocked);
    expect(loggedLines()).toEqual([
      {
        event: "tool_error",
        tool: ENHANCE_CONTACT_TOOL,
        code: "WRITE_UNRESOLVED",
        operation_id: operationId,
      },
      {
        event: "tool_error",
        tool: ENHANCE_CONTACT_TOOL,
        code: "WRITE_UNRESOLVED",
      },
    ]);
  });

  it.each([
    "VALIDATION_ERROR",
    "CONFIGURATION_ERROR",
    "SHEET_NOT_FOUND",
    "SHEET_SCHEMA_MISMATCH",
    "UPSTREAM_RATE_LIMITED",
    "UPSTREAM_TIMEOUT",
    "UPSTREAM_UNAVAILABLE",
    "INTERNAL_ERROR",
  ] as const)("maps the coordinator's %s to a fixed message", async (code) => {
    const writer = {
      enhanceContact: async (): Promise<EnhanceContactResult> => ({
        ok: false,
        code,
        operation_id: "op-1",
      }),
    };
    const client = await connect(() => writer);

    const result = await enhance(client, FILL_PHONE);

    expect(errorOf(result)).toEqual({
      code,
      message: expect.stringMatching(/\.$/),
      operation_id: "op-1",
    });
    expectNoLeak(result);
  });

  it("maps invalid configuration to CONFIGURATION_ERROR without naming values", async () => {
    const client = await connect(() => {
      throw new ConfigurationError([
        { key: "GOOGLE_SPREADSHEET_ID", problem: "invalid", detail: "bad" },
      ]);
    });

    const result = await enhance(client, FILL_PHONE);
    expect(errorOf(result)["code"]).toBe("CONFIGURATION_ERROR");
    expect(JSON.stringify(result)).not.toContain("GOOGLE_SPREADSHEET_ID");
  });

  it("maps a writer failure to INTERNAL_ERROR without its message, contact data or secrets", async () => {
    const client = await connect(() => ({
      enhanceContact: async (): Promise<EnhanceContactResult> => {
        throw new Error(`boom ${ADA.email} ${TEST_ACCESS_TOKEN}`);
      },
    }));

    const result = await enhance(client, FILL_PHONE);

    expect(errorOf(result)).toEqual({
      code: "INTERNAL_ERROR",
      message: "An internal error occurred.",
    });
    expectNoLeak(result);
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain("boom");
  });
});

describe("enhance_contact over the coordinator and the Google Sheets adapter", () => {
  it("updates exactly one row of the configured worksheet, and search reads the result", async () => {
    const api = fakeSheetsApi({
      sheets: [
        {
          title: TEST_SHEET_NAME,
          rows: [HEADER, contactRow(ADA), contactRow(GRACE)],
        },
      ],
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
      () => ({ enhanceContact: (input) => coordinator.enhance(input) }),
      "modern",
      repository,
    );

    const enhanced = structuredOf(await enhance(client, FILL_PHONE));
    expect(enhanced["changed_fields"]).toEqual(["phone"]);
    expect(api.writes()).toHaveLength(1);

    const found = await client.callTool({
      name: SEARCH_CONTACTS_TOOL,
      arguments: { query: "7946" },
    });
    expect(found.structuredContent).toEqual({
      contacts: [enhanced["contact"]],
      count: 1,
    });

    // The same call again is stale, so it cannot write twice.
    const repeated = await enhance(client, FILL_PHONE);
    expect(errorOf(repeated)["code"]).toBe("STALE_CONTACT");
    expect(api.writes()).toHaveLength(1);
  });
});

describe("enhance_contact routing to the write coordinator Durable Object", () => {
  it("forwards the enhancement to the coordinator object for the configured worksheet", async () => {
    const config = {
      spreadsheetId: TEST_SPREADSHEET_ID,
      sheetName: `MCP routing ${crypto.randomUUID()}`,
    };
    const stub = getWriteCoordinator(env.WRITE_COORDINATOR, config);
    const objectEnhance = vi.spyOn(
      WriteCoordinator.prototype,
      "enhanceContact",
    );
    const client = await connect(() =>
      durableObjectContactWriter(env.WRITE_COORDINATOR, config),
    );

    const result = await enhance(client, FILL_PHONE);

    // The configuration was passed in, so the Worker side never read it: this
    // CONFIGURATION_ERROR comes from inside the object, whose test
    // environment has no Google configuration.
    expect(errorOf(result)["code"]).toBe("CONFIGURATION_ERROR");
    expect(objectEnhance).toHaveBeenCalledExactlyOnceWith(FILL_PHONE);
    const isCoordinator = await runInDurableObject(
      stub,
      (instance) => instance instanceof WriteCoordinator,
    );
    expect(isCoordinator).toBe(true);
  });
});

describe("enhance_contact through the Worker entry point", () => {
  it.each(ERAS)(
    "is discoverable and fails safely without configuration (%s)",
    async (era) => {
      const client = await connectTo(
        (input, init) => exports.default.fetch(new Request(input, init)),
        era,
      );
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).toContain(ENHANCE_CONTACT_TOOL);

      const result = await enhance(client, FILL_PHONE);
      expect(errorOf(result)["code"]).toBe("CONFIGURATION_ERROR");
    },
  );
});
