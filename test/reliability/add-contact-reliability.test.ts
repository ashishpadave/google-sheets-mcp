/**
 * M3.3 reliability verification for `add_contact` (issue #37).
 *
 * The unit tests in `test/application/write-coordinator.test.ts` drive the
 * coordinator with a scripted repository. These tests instead compose the
 * real pieces the Durable Object composes (`src/coordinator/`):
 *
 *   ContactWriteCoordinator
 *     + DurableObjectJournalStore over real SQLite-backed object storage
 *     + GoogleSheetsContactRepository over an in-memory Sheets API
 *
 * and inject faults at the HTTP level, where Google's answers actually
 * arrive: a 403, a timeout, a lost response, a post-dispatch 5xx, a failed
 * reconciliation read, and an object aborted mid-append. Every test uses
 * an object of its own, addressed through the deterministic identity from
 * a worksheet name that no other test or environment uses, so an entry a
 * test leaves `UNRESOLVED` blocks only that test's coordinator.
 *
 * No network access or credentials are involved; the live checks are in
 * `test/live/add-contact.live.ts`.
 */
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { env as workerEnv } from "cloudflare:workers";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AddContactResult,
  ContactWriteCoordinator,
} from "../../src/application/writes/write-coordinator";
import { getWriteCoordinator } from "../../src/coordinator/identity";
import {
  DurableObjectJournalStore,
  JOURNAL_KEY_PREFIX,
} from "../../src/coordinator/journal-store";
import type { WriteCoordinator } from "../../src/coordinator/write-coordinator-object";
import {
  type AddContactInput,
  type Contact,
  deriveContactId,
  generateRecordVersion,
} from "../../src/domain/contacts";
import { hashAddPayload, type JournalEntry } from "../../src/domain/journal";
import { createMcpRequestHandler } from "../../src/mcp/handler";
import { ADD_CONTACT_TOOL } from "../../src/mcp/tools/add-contact";
import { SEARCH_CONTACTS_TOOL } from "../../src/mcp/tools/search-contacts";
import { GoogleSheetsContactRepository } from "../../src/sheets/google-sheets-contact-repository";
import type { CellValue } from "../../src/sheets/worksheet-contract";
import "../../src/index";
import {
  deferred,
  newCoordinator,
  sequentialIds,
} from "../helpers/coordinator";
import { jsonResponse } from "../helpers/google";
import {
  contactRow,
  type FakeSheet,
  fakeSheetsApi,
  HEADER,
  TEST_SPREADSHEET_ID,
  testContact,
  testTokenProvider,
} from "../helpers/sheets";

/** The coordinator's clock: every timestamp it sets is this instant. */
const NOW = "2026-12-23T10:00:00.000Z";

/** Two seed contacts sharing one email, as an external editor might leave. */
const SEED_ADA = testContact(0, {
  name: "Ada Lovelace",
  email: "ada@analytical.example",
  phone: "",
  company: "",
  notes: "Seed note",
});
const SEED_AUGUSTA = testContact(1, {
  name: "Augusta King",
  email: "ada@analytical.example",
  phone: "+44 20 7946 0100",
  company: "Analytical Engines",
  notes: "",
});

/**
 * What the Sheets API does with one append request the adapter sends:
 *
 * - `ok`: applied, answered 200;
 * - `reject`: not applied, answered 403 (a definite rejection);
 * - `timeout-applied` / `timeout-not-applied`: the request times out after
 *   / before Google applied it;
 * - `lost-applied` / `lost-not-applied`: the connection drops after /
 *   before Google applied it;
 * - `5xx-applied` / `5xx-not-applied`: answered 503 / 500 after / without
 *   applying it;
 * - `5xx-applied-altered`: answered 503, and the row found afterwards has
 *   the expected contact ID but different values (an external edit);
 * - `hang-applied` / `hang-not-applied`: the object dies while waiting,
 *   after / before Google applied it: the request never settles.
 */
type AppendMode =
  | "ok"
  | "reject"
  | "timeout-applied"
  | "timeout-not-applied"
  | "lost-applied"
  | "lost-not-applied"
  | "5xx-applied"
  | "5xx-not-applied"
  | "5xx-applied-altered"
  | "hang-applied"
  | "hang-not-applied";

const NEVER = new Promise<never>(() => undefined);

let rigCounter = 0;

/**
 * One isolated test environment: its own worksheet (and so its own
 * coordinator object and journal), its own in-memory spreadsheet, and the
 * fault script for the append requests that reach Google.
 */
function rig() {
  rigCounter += 1;
  const sheetName = `Reliability ${rigCounter} ${crypto.randomUUID()}`;
  const config = { spreadsheetId: TEST_SPREADSHEET_ID, sheetName };
  const sheet: FakeSheet = {
    title: sheetName,
    rows: [HEADER, contactRow(SEED_ADA), contactRow(SEED_AUGUSTA)],
  };
  const seedRows = structuredClone(sheet.rows);
  const api = fakeSheetsApi({ sheets: [sheet] });

  const state = {
    /** Consumed one per append request; `ok` when empty. */
    appendModes: [] as AppendMode[],
    /** The rows of every append request sent to Google, applied or not. */
    appends: [] as CellValue[][],
    /** Upcoming GET requests to answer with 503. */
    failingReads: 0,
    /** Runs when an append request is sent, before Google answers. */
    onAppend: async (): Promise<void> => undefined,
    /** Resolved when a `hang-*` append is reached. */
    interrupted: deferred(),
  };

  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const method = init.method ?? "GET";
    if (method === "GET" && state.failingReads > 0) {
      state.failingReads -= 1;
      return jsonResponse(503, {});
    }
    if (!(method === "POST" && url.includes(":append"))) {
      return api.fetch(url, init);
    }
    const [row] = (JSON.parse(String(init.body)) as { values: CellValue[][] })
      .values;
    state.appends.push([...(row ?? [])]);
    await state.onAppend();
    const apply = () => api.fetch(url, init);
    switch (state.appendModes.shift() ?? "ok") {
      case "ok":
        return apply();
      case "reject":
        return jsonResponse(403, { error: { code: 403 } });
      case "timeout-applied":
        await apply();
        throw new DOMException("The operation timed out.", "TimeoutError");
      case "timeout-not-applied":
        throw new DOMException("The operation timed out.", "TimeoutError");
      case "lost-applied":
        await apply();
        throw new TypeError("Network connection lost.");
      case "lost-not-applied":
        throw new TypeError("Network connection lost.");
      case "5xx-applied":
        await apply();
        return jsonResponse(503, {});
      case "5xx-not-applied":
        return jsonResponse(500, {});
      case "5xx-applied-altered": {
        const altered = [...(row ?? [])];
        altered[1] = "Edited Elsewhere";
        sheet.rows.push(altered);
        return jsonResponse(503, {});
      }
      case "hang-applied":
        await apply();
        state.interrupted.resolve();
        return NEVER;
      case "hang-not-applied":
        state.interrupted.resolve();
        return NEVER;
    }
  };

  const repository = new GoogleSheetsContactRepository({
    config,
    tokenProvider: testTokenProvider(),
    fetch,
    sleep: async () => undefined,
  });
  const newOperationId = sequentialIds(
    rigCounter.toString(16).padStart(8, "0"),
  );
  let stub: DurableObjectStub<WriteCoordinator> = getWriteCoordinator(
    workerEnv.WRITE_COORDINATOR,
    config,
  );

  /**
   * Runs `fn` inside the coordinator object, with a coordinator composed as
   * `WriteCoordinator` composes it. Each call creates a new coordinator,
   * like a reactivated object; concurrent adds share one call.
   */
  function run<T>(
    fn: (
      coordinator: ContactWriteCoordinator,
      store: DurableObjectJournalStore,
      storage: DurableObjectStorage,
    ) => Promise<T>,
  ): Promise<T> {
    return runInDurableObject(stub, (_instance, objectState) => {
      const store = new DurableObjectJournalStore(objectState.storage);
      const coordinator = newCoordinator(store, repository, {
        now: () => new Date(NOW),
        newOperationId,
      });
      return fn(coordinator, store, objectState.storage);
    });
  }

  return {
    config,
    sheet,
    api,
    state,
    repository,
    run,
    add: (input: AddContactInput) => run((c) => c.add(input)),
    journal: () => run((_c, store) => store.list()),
    /**
     * A hard abort, as on a crash. Stubs do not survive it, so the object is
     * addressed again from the same configuration.
     */
    restart: async () => {
      await abortAllDurableObjects();
      stub = getWriteCoordinator(workerEnv.WRITE_COORDINATOR, config);
    },
    /** Append requests sent for this contact, applied or not. */
    appendsOf: (contactId: string) =>
      state.appends.filter((row) => row[0] === contactId).length,
    /** Data rows added after the seed. */
    addedRows: () => sheet.rows.slice(seedRows.length),
    /** The seed rows are exactly as they were. */
    expectSeedUnchanged: () =>
      expect(sheet.rows.slice(0, seedRows.length)).toEqual(seedRows),
  };
}

function key(n: number): string {
  return `37000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
}

function grace(n: number, overrides: Partial<AddContactInput> = {}) {
  return {
    idempotency_key: key(n),
    name: `Grace Hopper ${n}`,
    email: `grace${n}@navy.example`,
    phone: "",
    company: "Compiler Works",
    notes: "",
    ...overrides,
  } satisfies AddContactInput;
}

/** The contact an add of `input` creates under the fixed clock. */
function expectedContact(input: AddContactInput): Contact {
  return {
    contact_id: deriveContactId(input.idempotency_key),
    name: input.name.trim(),
    email: input.email.trim().toLowerCase(),
    phone: input.phone.trim(),
    company: input.company.trim(),
    notes: input.notes.trim(),
    created_at: NOW,
    updated_at: "",
  };
}

function outcomeOf(result: AddContactResult): string {
  return result.ok ? result.outcome : result.code;
}

describe("concurrent adds over Durable Object storage and the Sheets adapter", () => {
  it("same key and same payload: exactly one append; every retry returns the same contact", async () => {
    const env = rig();
    env.state.onAppend = () => new Promise((r) => setTimeout(r, 5));
    const input = grace(1);
    // The same logical add, retried with differently spelled values that
    // normalize to the same payload.
    const variants: AddContactInput[] = [
      input,
      { ...input, name: `  ${input.name}  ` },
      { ...input, email: input.email.toUpperCase() },
      { ...input, idempotency_key: input.idempotency_key.toUpperCase() },
      input,
      input,
      input,
      input,
    ];

    const results = await env.run((coordinator) =>
      Promise.all(variants.map((v) => coordinator.add(v))),
    );

    const contact = expectedContact(input);
    expect(results[0]).toEqual({
      ok: true,
      outcome: "CREATED",
      operation_id: expect.any(String),
      contact,
    });
    for (const replay of results.slice(1)) {
      expect(replay).toEqual({
        ok: true,
        outcome: "IDEMPOTENT_REPLAY",
        contact,
      });
    }
    expect(env.state.appends).toHaveLength(1);
    expect(env.addedRows()).toEqual([contactRow(contact)]);
    expect(await env.journal()).toEqual([
      expect.objectContaining({ status: "SUCCEEDED", attempt_count: 1 }),
    ]);

    // A retry after the object restarts still writes nothing.
    await env.restart();
    expect(await env.add(input)).toEqual({
      ok: true,
      outcome: "IDEMPOTENT_REPLAY",
      contact,
    });
    expect(env.state.appends).toHaveLength(1);
    env.expectSeedUnchanged();
  });

  it("same key with a different payload: IDEMPOTENCY_CONFLICT and no second append", async () => {
    const env = rig();
    env.state.onAppend = () => new Promise((r) => setTimeout(r, 5));
    const input = grace(2);
    const others: AddContactInput[] = [
      { ...input, name: "Someone Else" },
      { ...input, email: "other@navy.example" },
      { ...input, notes: "Different notes" },
      { ...input, company: "" },
    ];

    const results = await env.run((coordinator) =>
      Promise.all([input, ...others].map((v) => coordinator.add(v))),
    );

    expect(results.map(outcomeOf)).toEqual([
      "CREATED",
      "IDEMPOTENCY_CONFLICT",
      "IDEMPOTENCY_CONFLICT",
      "IDEMPOTENCY_CONFLICT",
      "IDEMPOTENCY_CONFLICT",
    ]);
    for (const conflict of results.slice(1)) {
      expect(conflict).toEqual({
        ok: false,
        code: "IDEMPOTENCY_CONFLICT",
        contact_id: deriveContactId(input.idempotency_key),
      });
    }
    expect(env.state.appends).toHaveLength(1);
    expect(env.addedRows()).toEqual([contactRow(expectedContact(input))]);
    expect(await env.journal()).toHaveLength(1);
    env.expectSeedUnchanged();
  });

  it("distinct keys with the same normalized email: one append; the others get the new contact as a duplicate candidate", async () => {
    const env = rig();
    env.state.onAppend = () => new Promise((r) => setTimeout(r, 5));
    const emails = [
      "shared@navy.example",
      "  Shared@Navy.Example ",
      "SHARED@NAVY.EXAMPLE",
      "shared@navy.example ",
      " sHaReD@nAvY.eXaMpLe",
      "shared@navy.example",
    ];
    const inputs = emails.map((email, i) => grace(10 + i, { email }));

    const results = await env.run((coordinator) =>
      Promise.all(inputs.map((v) => coordinator.add(v))),
    );

    const created = expectedContact(inputs[0] as AddContactInput);
    expect(results.map(outcomeOf)).toEqual([
      "CREATED",
      ...Array(5).fill("DUPLICATE_CONTACT"),
    ]);
    const recordVersion = await generateRecordVersion(created);
    for (const result of results.slice(1)) {
      expect(result).toMatchObject({
        ok: false,
        code: "DUPLICATE_CONTACT",
        candidates: [
          {
            contact: created,
            record_version: recordVersion,
            fields: { email: { status: "equal" } },
          },
        ],
      });
    }
    expect(env.state.appends).toHaveLength(1);
    expect(env.addedRows()).toEqual([contactRow(created)]);
    expect(await env.journal()).toHaveLength(1);
    env.expectSeedUnchanged();
  });
});

describe("add_contact results against the worksheet", () => {
  it("existing duplicate email: every candidate with its comparison preview; the worksheet is unchanged", async () => {
    const env = rig();
    const before = structuredClone(env.sheet.rows);

    const result = await env.add({
      idempotency_key: key(20),
      name: "Ada King",
      email: "  ADA@Analytical.Example ",
      phone: "+44 20 7946 0999",
      company: "Analytical Engines",
      notes: "",
    });

    expect(result).toEqual({
      ok: false,
      code: "DUPLICATE_CONTACT",
      candidates: [
        {
          contact: SEED_ADA,
          record_version: await generateRecordVersion(SEED_ADA),
          fields: {
            name: {
              status: "different",
              existing: "Ada Lovelace",
              proposed: "Ada King",
            },
            email: {
              status: "equal",
              existing: "ada@analytical.example",
              proposed: "ada@analytical.example",
            },
            phone: {
              status: "missing",
              existing: "",
              proposed: "+44 20 7946 0999",
            },
            company: {
              status: "missing",
              existing: "",
              proposed: "Analytical Engines",
            },
            notes: {
              status: "not_proposed",
              existing: "Seed note",
              proposed: "",
            },
          },
        },
        {
          contact: SEED_AUGUSTA,
          record_version: await generateRecordVersion(SEED_AUGUSTA),
          fields: {
            name: {
              status: "different",
              existing: "Augusta King",
              proposed: "Ada King",
            },
            email: {
              status: "equal",
              existing: "ada@analytical.example",
              proposed: "ada@analytical.example",
            },
            phone: {
              status: "different",
              existing: "+44 20 7946 0100",
              proposed: "+44 20 7946 0999",
            },
            company: {
              status: "equal",
              existing: "Analytical Engines",
              proposed: "Analytical Engines",
            },
            notes: { status: "not_proposed", existing: "", proposed: "" },
          },
        },
      ],
    });
    expect(env.api.writes()).toEqual([]);
    expect(env.state.appends).toEqual([]);
    expect(env.sheet.rows).toEqual(before);
    expect(await env.journal()).toEqual([]);
  });

  it("no duplicate: one canonical row with the deterministic ID and server timestamps", async () => {
    const env = rig();
    const input = grace(21, {
      name: "  Katherine Johnson ",
      email: " Katherine@NASA.Example ",
      phone: " +1 555 0142 ",
      company: " Langley ",
      notes: " Orbital mechanics ",
    });

    const result = await env.add(input);

    const contact: Contact = {
      // UUID v5 of the idempotency key: the same key always gives this ID.
      contact_id: deriveContactId(key(21)),
      name: "Katherine Johnson",
      email: "katherine@nasa.example",
      phone: "+1 555 0142",
      company: "Langley",
      notes: "Orbital mechanics",
      created_at: NOW,
      updated_at: "",
    };
    expect(result).toEqual({
      ok: true,
      outcome: "CREATED",
      operation_id: expect.any(String),
      contact,
    });
    expect(env.addedRows()).toEqual([contactRow(contact)]);
    expect(env.state.appends).toEqual([contactRow(contact)]);
    const [entry] = await env.journal();
    expect(entry).toMatchObject({
      operation_type: "add",
      status: "SUCCEEDED",
      contact_id: contact.contact_id,
      payload_hash: await hashAddPayload(contact),
      created_at: NOW,
    });
    env.expectSeedUnchanged();
  });

  it("keeps formula-like values literal: sent with RAW input and stored as typed", async () => {
    const env = rig();
    const input = grace(22, {
      name: '=HYPERLINK("https://example.com","click")',
      email: "formula@navy.example",
      phone: "+1 555 0199",
      company: "+SUM(1,1)",
      notes: "@cmd\n-2+3\n=IMPORTXML(A1,B1)",
    });

    const result = await env.add(input);
    expect(outcomeOf(result)).toBe("CREATED");

    const [append] = env.api.writes();
    const url = new URL(append?.url ?? "");
    expect(url.searchParams.get("valueInputOption")).toBe("RAW");
    expect(JSON.parse(String(append?.init.body))).toEqual({
      majorDimension: "ROWS",
      values: [contactRow(expectedContact(input))],
    });
    const stored = await env.repository.findById(
      deriveContactId(input.idempotency_key),
    );
    expect(stored).toMatchObject({
      name: '=HYPERLINK("https://example.com","click")',
      company: "+SUM(1,1)",
      notes: "@cmd\n-2+3\n=IMPORTXML(A1,B1)",
    });
  });
});

describe("journal at the dispatch boundary", () => {
  it("is PENDING with attempt_count 1, durably, when the append request is sent", async () => {
    const env = rig();
    const input = grace(30);
    const atDispatch: JournalEntry[][] = [];
    const puts: Pick<JournalEntry, "status" | "attempt_count">[] = [];

    await env.run(async (coordinator, store, storage) => {
      const put = store.put.bind(store);
      vi.spyOn(store, "put").mockImplementation(async (entry) => {
        await put(entry);
        puts.push({ status: entry.status, attempt_count: entry.attempt_count });
      });
      env.state.onAppend = async () => {
        // Straight from durable storage, not from the coordinator.
        const stored = await storage.list<JournalEntry>({
          prefix: JOURNAL_KEY_PREFIX,
        });
        atDispatch.push([...stored.values()]);
      };
      return coordinator.add(input);
    });

    expect(atDispatch).toEqual([
      [
        expect.objectContaining({
          status: "PENDING",
          attempt_count: 1,
          contact_id: deriveContactId(input.idempotency_key),
          payload_hash: await hashAddPayload(expectedContact(input)),
          observations: [],
          resolution: null,
        }),
      ],
    ]);
    expect(puts).toEqual([
      { status: "PENDING", attempt_count: 0 },
      { status: "PENDING", attempt_count: 1 },
      { status: "SUCCEEDED", attempt_count: 1 },
    ]);
  });
});

interface AppendFailureCase {
  readonly mode: AppendMode;
  readonly result: string;
  readonly status: "FAILED" | "SUCCEEDED" | "UNRESOLVED";
  /** Whether a reconciliation read was recorded, and what it found. */
  readonly observed: boolean | null;
}

const APPEND_FAILURES: readonly AppendFailureCase[] = [
  // Definite: the request was refused. No read is needed.
  {
    mode: "reject",
    result: "CONFIGURATION_ERROR",
    status: "FAILED",
    observed: null,
  },
  // Ambiguous, and the row landed: reconciliation proves success.
  {
    mode: "timeout-applied",
    result: "CREATED",
    status: "SUCCEEDED",
    observed: true,
  },
  {
    mode: "lost-applied",
    result: "CREATED",
    status: "SUCCEEDED",
    observed: true,
  },
  {
    mode: "5xx-applied",
    result: "CREATED",
    status: "SUCCEEDED",
    observed: true,
  },
  // Ambiguous, and no matching row: never FAILED, always UNRESOLVED.
  {
    mode: "timeout-not-applied",
    result: "WRITE_UNRESOLVED",
    status: "UNRESOLVED",
    observed: false,
  },
  {
    mode: "lost-not-applied",
    result: "WRITE_UNRESOLVED",
    status: "UNRESOLVED",
    observed: false,
  },
  {
    mode: "5xx-not-applied",
    result: "WRITE_UNRESOLVED",
    status: "UNRESOLVED",
    observed: false,
  },
  // The expected ID with a different payload hash is not proof either.
  {
    mode: "5xx-applied-altered",
    result: "WRITE_UNRESOLVED",
    status: "UNRESOLVED",
    observed: true,
  },
];

describe("append failures over the Sheets adapter", () => {
  it.each(APPEND_FAILURES)(
    "$mode: $result, journaled $status, the append sent once",
    async ({ mode, result, status, observed }) => {
      const env = rig();
      env.state.appendModes = [mode];
      const input = grace(40);
      const contactId = deriveContactId(input.idempotency_key);

      const first = await env.add(input);
      expect(outcomeOf(first)).toBe(result);
      if (!first.ok) {
        // A journaled failure names its operation.
        expect(first).toHaveProperty("operation_id");
      }

      const [entry] = await env.journal();
      expect(entry).toMatchObject({ status, attempt_count: 1 });
      expect(entry?.observations.map((o) => o.contact_found)).toEqual(
        observed === null ? [] : [observed],
      );

      // A different contact, then a retry of the same add.
      const next = await env.add(grace(41));
      const retry = await env.add(input);
      if (status === "UNRESOLVED") {
        expect(next).toEqual({ ok: false, code: "WRITE_UNRESOLVED" });
        expect(retry).toEqual({ ok: false, code: "WRITE_UNRESOLVED" });
        expect(env.state.appends).toHaveLength(1);
        // The entry is never changed by the blocked writes.
        expect(await env.journal()).toEqual([entry]);
      } else {
        expect(outcomeOf(next)).toBe("CREATED");
        // FAILED: the retry is a new attempt; SUCCEEDED: a replay.
        expect(outcomeOf(retry)).toBe(
          status === "FAILED" ? "CREATED" : "IDEMPOTENT_REPLAY",
        );
      }
      // The ambiguous append was never sent again.
      expect(env.appendsOf(contactId)).toBe(status === "FAILED" ? 2 : 1);
      env.expectSeedUnchanged();
    },
  );

  it("keeps an entry PENDING while the reconciliation read fails, and reconciles it before the next write", async () => {
    const env = rig();
    const input = grace(42);
    env.state.appendModes = ["timeout-not-applied"];
    // Every read fails from the moment the append is sent.
    env.state.onAppend = async () => {
      env.state.failingReads = Number.POSITIVE_INFINITY;
    };

    expect(await env.add(input)).toMatchObject({
      ok: false,
      code: "WRITE_UNRESOLVED",
      operation_id: expect.any(String),
    });
    expect(await env.journal()).toEqual([
      expect.objectContaining({ status: "PENDING", observations: [] }),
    ]);
    // Still unreadable: the next write is blocked and the entry stays PENDING.
    env.state.onAppend = async () => undefined;
    expect(await env.add(grace(43))).toEqual({
      ok: false,
      code: "WRITE_UNRESOLVED",
    });
    expect(await env.journal()).toEqual([
      expect.objectContaining({ status: "PENDING" }),
    ]);

    // The delayed append lands and reads work again.
    env.sheet.rows.push(contactRow(expectedContact(input)));
    env.state.failingReads = 0;
    expect(outcomeOf(await env.add(grace(43)))).toBe("CREATED");
    const statuses = (await env.journal()).map((e) => [e.contact_id, e.status]);
    expect(statuses).toEqual(
      expect.arrayContaining([
        [deriveContactId(input.idempotency_key), "SUCCEEDED"],
        [deriveContactId(key(43)), "SUCCEEDED"],
      ]),
    );
    expect(env.appendsOf(deriveContactId(input.idempotency_key))).toBe(1);
  });
});

describe("coordinator interrupted mid-append, then restarted", () => {
  async function interrupt(
    env: ReturnType<typeof rig>,
    input: AddContactInput,
  ) {
    await env.run(async (coordinator) => {
      void coordinator.add(input);
      await env.state.interrupted.promise;
    });
    await env.restart();
  }

  it("an append that landed reconciles to SUCCEEDED before the next write, and is not resent", async () => {
    const env = rig();
    const input = grace(50);
    env.state.appendModes = ["hang-applied"];
    await interrupt(env, input);

    expect(await env.journal()).toEqual([
      expect.objectContaining({ status: "PENDING", attempt_count: 1 }),
    ]);
    expect(outcomeOf(await env.add(grace(51)))).toBe("CREATED");
    expect(await env.add(input)).toEqual({
      ok: true,
      outcome: "IDEMPOTENT_REPLAY",
      contact: expectedContact(input),
    });
    expect(
      (await env.journal()).find(
        (e) => e.contact_id === deriveContactId(input.idempotency_key),
      ),
    ).toMatchObject({ status: "SUCCEEDED" });
    expect(env.appendsOf(deriveContactId(input.idempotency_key))).toBe(1);
  });

  it("an append with no row becomes UNRESOLVED and blocks every write across further restarts", async () => {
    const env = rig();
    const input = grace(52);
    env.state.appendModes = ["hang-not-applied"];
    await interrupt(env, input);

    expect(await env.add(grace(53))).toEqual({
      ok: false,
      code: "WRITE_UNRESOLVED",
    });
    const [unresolved] = await env.journal();
    expect(unresolved).toMatchObject({
      status: "UNRESOLVED",
      attempt_count: 1,
      resolution: null,
      observations: [expect.objectContaining({ contact_found: false })],
    });

    // The delayed append lands while the object is gone. Elapsed time and
    // later evidence never change an UNRESOLVED entry automatically.
    env.sheet.rows.push(contactRow(expectedContact(input)));
    await env.restart();

    for (const attempt of [grace(53), input, grace(54)]) {
      expect(await env.add(attempt)).toEqual({
        ok: false,
        code: "WRITE_UNRESOLVED",
      });
    }
    await env.restart();
    expect(await env.add(grace(55))).toEqual({
      ok: false,
      code: "WRITE_UNRESOLVED",
    });
    expect(await env.journal()).toEqual([unresolved]);
    expect(env.state.appends).toHaveLength(1);
  });
});

describe("search_contacts while writes are blocked", () => {
  const openClients: Client[] = [];
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(async () => {
    await Promise.all(openClients.splice(0).map((c) => c.close()));
    vi.restoreAllMocks();
  });

  it("still reads through its own path, while add_contact reports WRITE_UNRESOLVED", async () => {
    const env = rig();
    env.state.appendModes = ["timeout-not-applied"];
    const handle = createMcpRequestHandler({
      contactRepository: () => env.repository,
      contactWriter: () => ({
        addContact: (input) => env.add(input),
        enhanceContact: async () => {
          throw new Error("not used by these tests");
        },
      }),
    });
    const client = new Client({ name: "reliability-test", version: "0.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), {
        fetch: (input, init) => handle(new Request(input, init)),
      }),
    );
    openClients.push(client);

    const blocked = await client.callTool({
      name: ADD_CONTACT_TOOL,
      arguments: grace(60),
    });
    expect(blocked.isError).toBe(true);
    expect(JSON.stringify(blocked.content)).toContain("WRITE_UNRESOLVED");
    const appendsBefore = env.state.appends.length;

    const found = await client.callTool({
      name: SEARCH_CONTACTS_TOOL,
      arguments: { query: "analytical" },
    });
    expect(found.structuredContent).toEqual({
      contacts: [SEED_ADA, SEED_AUGUSTA],
      count: 2,
    });
    expect(env.state.appends).toHaveLength(appendsBefore);
    expect(await env.journal()).toEqual([
      expect.objectContaining({ status: "UNRESOLVED" }),
    ]);
  });
});
