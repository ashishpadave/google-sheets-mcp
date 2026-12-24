/**
 * The journal administration entrypoint (ADR-006) in local workerd. The real
 * remote binding is proven separately, by scripts/prove-journal-access.mjs.
 */
import {
  createExecutionContext,
  evictDurableObject,
  runInDurableObject,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import adminConfigText from "../../admin/wrangler.test-worker.jsonc?raw";
import {
  getWriteCoordinator,
  writeCoordinatorName,
} from "../../src/coordinator/identity";
import { JournalAdministration } from "../../src/application/journal-admin/journal-administration";
import { JournalAdmin } from "../../src/coordinator/journal-admin";
import {
  DurableObjectJournalStore,
  journalKey,
} from "../../src/coordinator/journal-store";
import { WriteCoordinator } from "../../src/coordinator/write-coordinator-object";
import { hashAddPayload, type JournalEntry } from "../../src/domain/journal";
import * as worker from "../../src/index";
import { GoogleSheetsContactRepository } from "../../src/sheets/google-sheets-contact-repository";
import {
  enrolledSigner,
  newSigner,
  statement,
  testOperator,
} from "../helpers/operator";
import {
  contactRow,
  fakeSheetsApi,
  HEADER,
  TEST_SHEET_NAME,
  TEST_SPREADSHEET_ID,
  testContact,
  testTokenProvider,
} from "../helpers/sheets";
import { authorizedWorkerFetch } from "../helpers/worker";

const LOCATION = {
  spreadsheetId: TEST_SPREADSHEET_ID,
  sheetName: TEST_SHEET_NAME,
};

function admin(overrides: Partial<Env>): JournalAdmin {
  return new JournalAdmin(createExecutionContext(), { ...env, ...overrides });
}

function objectId(location: typeof LOCATION): string {
  return env.WRITE_COORDINATOR.idFromName(
    writeCoordinatorName(location),
  ).toString();
}

describe("JournalAdmin.target", () => {
  it("returns the coordinator's own ID without needing any secret", async () => {
    const result = await admin({
      GOOGLE_SPREADSHEET_ID: LOCATION.spreadsheetId,
      GOOGLE_SHEET_NAME: LOCATION.sheetName,
      GOOGLE_SERVICE_ACCOUNT_JSON: "",
      MCP_BEARER_TOKEN: "",
    }).target();

    expect(result).toEqual({ ok: true, target: objectId(LOCATION) });
  });

  it("differs for another worksheet and leaves storage empty", async () => {
    const other = { ...LOCATION, sheetName: `Other ${crypto.randomUUID()}` };
    const result = await admin({
      GOOGLE_SPREADSHEET_ID: other.spreadsheetId,
      GOOGLE_SHEET_NAME: other.sheetName,
    }).target();

    expect(result).toEqual({ ok: true, target: objectId(other) });
    expect(objectId(other)).not.toBe(objectId(LOCATION));
    const stub = getWriteCoordinator(env.WRITE_COORDINATOR, other);
    const stored = await runInDurableObject(stub, (_, state) =>
      state.storage.list(),
    );
    expect(stored.size).toBe(0);
  });

  it("reports missing configuration by code only", async () => {
    const result = await admin({
      GOOGLE_SPREADSHEET_ID: "",
      GOOGLE_SHEET_NAME: "",
    }).target();

    expect(result).toEqual({ ok: false, code: "CONFIGURATION_ERROR" });
  });
});

describe("signed commands on the real Durable Object", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** An entrypoint and coordinator of its own, with no Worker secrets. */
  async function setUp(stored: Record<string, unknown> = {}) {
    const location = { ...LOCATION, sheetName: `Admin ${crypto.randomUUID()}` };
    const stub = getWriteCoordinator(env.WRITE_COORDINATOR, location);
    await runInDurableObject(stub, async (_, state) => {
      for (const [key, value] of Object.entries(stored)) {
        await state.storage.put(key, value);
      }
    });
    const signer = await enrolledSigner();
    return {
      stub,
      entrypoint: admin({
        GOOGLE_SPREADSHEET_ID: location.spreadsheetId,
        GOOGLE_SHEET_NAME: location.sheetName,
      }),
      sign: (command: string, params = {}, overrides = {}) =>
        signer.sign(statement(command, objectId(location), params, overrides)),
      contents: () =>
        runInDurableObject(stub, async (_, state) => [
          ...(await state.storage.list()),
        ]),
    };
  }

  async function unresolvedEntry(): Promise<JournalEntry> {
    const contact = testContact();
    return {
      operation_id: crypto.randomUUID(),
      operation_type: "add",
      status: "UNRESOLVED",
      contact_id: contact.contact_id,
      idempotency_key: "0f8fad5b-d9cb-469f-a165-70867728950e",
      payload_hash: await hashAddPayload(contact),
      created_at: "2026-12-24T10:00:00.000Z",
      updated_at: "2026-12-24T10:00:01.000Z",
      attempt_count: 1,
      observations: [],
      resolution: null,
    };
  }

  it("lists and inspects a blocked journal without changing it", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const entry = await unresolvedEntry();
    const badKey = journalKey(crypto.randomUUID());
    const { entrypoint, sign, contents } = await setUp({
      [journalKey(entry.operation_id)]: entry,
      [badKey]: { status: "UNRESOLVED" },
      "journal/person0@example.com": {},
    });
    const before = await contents();

    expect(await entrypoint.list(await sign("list"))).toEqual({
      ok: true,
      writes_blocked: true,
      entries: [
        {
          operation_id: entry.operation_id,
          operation_type: "add",
          status: "UNRESOLVED",
          created_at: entry.created_at,
          updated_at: entry.updated_at,
        },
      ],
      unreadable_count: 2,
      unreadable_keys: expect.arrayContaining([
        badKey,
        "journal/(unrecognized key)",
      ]),
    });
    expect(
      await entrypoint.inspect(
        await sign("inspect", { operation_id: entry.operation_id }),
      ),
    ).toMatchObject({
      ok: true,
      entry,
      sheet_check: {
        state: "UNREADABLE",
        error: { code: "CONFIGURATION_ERROR" },
      },
    });
    expect(
      await entrypoint.inspect(
        await sign("inspect", { operation_id: badKey.slice(8) }),
      ),
    ).toEqual({ ok: false, code: "JOURNAL_UNREADABLE" });

    expect(await contents()).toEqual(before);
    expect(log.mock.calls.map(([line]) => JSON.parse(line))).toEqual(
      [
        ["list", "OK", null],
        ["inspect", "OK", entry.operation_id],
        ["inspect", "JOURNAL_UNREADABLE", badKey.slice(8)],
      ].map(([command, result, operation_id]) => ({
        event: "journal_admin",
        command,
        result,
        operator_id: testOperator.operatorId,
        operation_id,
      })),
    );
  });

  it("refuses replays, unsigned calls and the bearer token", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const { entrypoint, stub, sign, contents } = await setUp();
    const signed = await sign("list");

    expect((await entrypoint.list(signed)).ok).toBe(true);
    expect(await entrypoint.list(signed)).toEqual({
      ok: false,
      code: "UNAUTHORIZED",
    });
    for (const request of [undefined, env.MCP_BEARER_TOKEN, {}]) {
      // Past the entrypoint, the object itself still refuses.
      expect(await stub.listJournal(request)).toMatchObject({
        ok: false,
        code: "INVALID_REQUEST",
      });
      expect(await stub.inspectJournal(request)).toMatchObject({ ok: false });
    }
    expect(await contents()).toEqual([]);
  });

  it("forgets accepted requests when the object restarts, but not their age", async () => {
    // The accepted limitation (owner decision on PR #65): a captured read can
    // be repeated once per restart, until it is five minutes old.
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const { entrypoint, stub, sign, contents } = await setUp();
    const refused = { ok: false, code: "UNAUTHORIZED" };
    const signed = await sign("list");
    expect((await entrypoint.list(signed)).ok).toBe(true);
    expect(await entrypoint.list(signed)).toEqual(refused);

    await evictDurableObject(stub);
    expect((await entrypoint.list(signed)).ok).toBe(true);
    expect(await entrypoint.list(signed)).toEqual(refused);

    await evictDurableObject(stub);
    const expired = await sign(
      "list",
      {},
      { issued_at: new Date(Date.now() - 5 * 60_000 - 1).toISOString() },
    );
    expect(await entrypoint.list(expired)).toEqual(refused);
    expect(await contents()).toEqual([]);
  });

  it("applies a new operator list only in a restarted object", async () => {
    // Local half of the revocation check. A second instance over the same
    // storage stands for the object after a deployment and restart. What a
    // deployment does to the variable is checked on Cloudflare itself.
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const entry = await unresolvedEntry();
    const { stub, sign } = await setUp({
      [journalKey(entry.operation_id)]: entry,
    });
    const other = { operator_id: "other", public_key: "" };
    other.public_key = (await newSigner()).publicKey;
    const listAfterRestart = async (
      // The generated type differs between an empty and a filled list.
      operators: Env["JOURNAL_OPERATORS"],
    ) => {
      const request = await sign("list");
      return runInDurableObject(stub, (_, state) =>
        new WriteCoordinator(state, {
          ...env,
          JOURNAL_OPERATORS: operators,
        }).listJournal(request),
      );
    };

    expect(await listAfterRestart(env.JOURNAL_OPERATORS)).toMatchObject({
      ok: true,
      writes_blocked: true,
    });
    expect(await listAfterRestart([other])).toEqual({
      ok: false,
      code: "UNAUTHORIZED",
    });
    expect(await listAfterRestart([])).toEqual({
      ok: false,
      code: "ADMIN_DISABLED",
    });
    // The instance that is still running keeps the list it started with.
    expect((await stub.listJournal(await sign("list"))).ok).toBe(true);
  });

  it("sends Google Sheets read requests only", async () => {
    const entry = await unresolvedEntry();
    const { stub, sign, contents } = await setUp({
      [journalKey(entry.operation_id)]: entry,
    });
    const api = fakeSheetsApi({
      sheets: [
        { title: TEST_SHEET_NAME, rows: [HEADER, contactRow(testContact())] },
      ],
    });
    const request = await sign("inspect", { operation_id: entry.operation_id });
    const before = await contents();
    const result = await runInDurableObject(stub, (instance, state) =>
      new JournalAdministration({
        journal: new DurableObjectJournalStore(state.storage),
        openRepository: () =>
          new GoogleSheetsContactRepository({
            config: LOCATION,
            tokenProvider: testTokenProvider(),
            fetch: api.fetch,
          }),
        operators: env.JOURNAL_OPERATORS,
        target: instance.adminTarget(),
        log: () => undefined,
      }).inspect(request),
    );

    expect(result).toMatchObject({
      ok: true,
      sheet_check: { state: "MATCHES_EXPECTED", same_email_count: 0 },
    });
    expect(api.requests.length).toBeGreaterThan(0);
    expect(api.writes()).toEqual([]);
    expect(await contents()).toEqual(before);
  });

  it("reports a Worker without a spreadsheet by code only", async () => {
    expect(await admin({}).list(undefined)).toEqual({
      ok: false,
      code: "CONFIGURATION_ERROR",
    });
  });
});

describe("administrative surface", () => {
  it("is RPC only", () => {
    expect(Object.getOwnPropertyNames(JournalAdmin.prototype).sort()).toEqual([
      "constructor",
      "inspect",
      "list",
      "target",
    ]);
    expect("fetch" in JournalAdmin.prototype).toBe(false);
    expect(Object.keys(worker).sort()).toEqual([
      "JournalAdmin",
      "WriteCoordinator",
      "default",
    ]);
    expect(Object.keys(worker.default)).toEqual(["fetch"]);
  });

  it.each([
    "/admin",
    "/journal",
    "/JournalAdmin",
    "/target",
    "/list",
    "/inspect",
    "/rpc",
  ])("is not reachable at %s with the MCP bearer token", async (path) => {
    for (const method of ["GET", "POST"]) {
      const response = await authorizedWorkerFetch(
        `https://example.com${path}`,
        { method },
      );
      expect(response.status).toBe(404);
    }
  });
});

describe("MCP tools", () => {
  it("are exactly the three contact tools", async () => {
    const response = await authorizedWorkerFetch("https://example.com/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    const text = await response.text();

    expect(
      [...text.matchAll(/"name":"(\w+)"/g)].map((m) => m[1]).sort(),
    ).toEqual(["add_contact", "enhance_contact", "search_contacts"]);
  });
});

describe("admin/wrangler.test-worker.jsonc", () => {
  const config = JSON.parse(
    adminConfigText.replace(/^\s*\/\/.*$/gm, ""),
  ) as Record<string, unknown>;

  it("has nothing to deploy and reaches the test Worker only", () => {
    expect(config).not.toHaveProperty("main");
    expect(config).not.toHaveProperty("routes");
    expect(config).not.toHaveProperty("vars");
    expect(config).toMatchObject({
      name: "google-sheets-crm-mcp-journal-admin",
      workers_dev: false,
      preview_urls: false,
      services: [
        {
          service: "google-sheets-crm-mcp-journal-test",
          entrypoint: "JournalAdmin",
        },
        { service: "google-sheets-crm-mcp-journal-test" },
      ],
    });
  });
});
