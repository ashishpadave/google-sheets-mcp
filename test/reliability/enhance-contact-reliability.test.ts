/**
 * The enhancement workflow composed as the Durable Object composes it
 * (issues #43 and #45): `ContactWriteCoordinator` with the journal in real
 * SQLite-backed object storage and the Google Sheets adapter over an
 * in-memory Sheets API, with faults injected into the HTTP update request.
 * Every test addresses an object of its own, so an entry one test leaves
 * `UNRESOLVED` blocks only that test. No network access or credentials are
 * involved; the live checks are in `test/live/enhance-contact.live.ts`.
 */
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { env as workerEnv } from "cloudflare:workers";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ContactWriteCoordinator } from "../../src/application/writes/write-coordinator";
import { getWriteCoordinator } from "../../src/coordinator/identity";
import {
  DurableObjectJournalStore,
  JOURNAL_KEY_PREFIX,
} from "../../src/coordinator/journal-store";
import {
  type Contact,
  type EnhanceContactInput,
  generateRecordVersion,
} from "../../src/domain/contacts";
import type { JournalEntry } from "../../src/domain/journal";
import { createMcpRequestHandler } from "../../src/mcp/handler";
import { ADD_CONTACT_TOOL } from "../../src/mcp/tools/add-contact";
import { ENHANCE_CONTACT_TOOL } from "../../src/mcp/tools/enhance-contact";
import { SEARCH_CONTACTS_TOOL } from "../../src/mcp/tools/search-contacts";
import { GoogleSheetsContactRepository } from "../../src/sheets/google-sheets-contact-repository";
import "../../src/index";
import {
  deferred,
  newCoordinator,
  sequentialIds,
  testAdd,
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

const NOW = "2026-12-23T10:00:00.000Z";
const FIRST = testContact(0);
const TARGET = testContact(1);
const LAST = testContact(2);
const ENHANCED: Contact = {
  ...TARGET,
  notes: "Synthetic new note",
  updated_at: NOW,
};
const ADD = testAdd("43000000-0000-4000-8000-000000000002", {
  name: "New Person",
  email: "new.person@example.com",
}).input;

/** Answers one update request; `apply` performs it on the fake sheet. */
type UpdateFault = (apply: () => Promise<Response>) => Promise<Response>;

const timeout = () =>
  new DOMException("The operation timed out.", "TimeoutError");

function rig(fault: UpdateFault = (apply) => apply()) {
  const config = {
    spreadsheetId: TEST_SPREADSHEET_ID,
    sheetName: `Enhance ${crypto.randomUUID()}`,
  };
  const sheet: FakeSheet = {
    title: config.sheetName,
    rows: [HEADER, ...[FIRST, TARGET, LAST].map(contactRow)],
  };
  const api = fakeSheetsApi({ sheets: [sheet] });
  /** URLs of the update requests sent to Google, applied or not. */
  const updates: string[] = [];
  /** While `readsFail`, every read is answered with 503. */
  const state = { readsFail: false };
  const repository = new GoogleSheetsContactRepository({
    config,
    tokenProvider: testTokenProvider(),
    sleep: async () => undefined,
    fetch: async (url: string, init: RequestInit) => {
      if ((init.method ?? "GET") === "GET" && state.readsFail) {
        return jsonResponse(503, {});
      }
      if (init.method !== "PUT") {
        return api.fetch(url, init);
      }
      updates.push(decodeURIComponent(new URL(url).pathname));
      return fault(() => api.fetch(url, init));
    },
  });
  const newOperationId = sequentialIds("43000000");
  return {
    sheet,
    updates,
    state,
    repository,
    /** Every request sent that would change the spreadsheet. */
    writes: () => api.writes(),
    /** Runs `fn` in the object with a new coordinator, as if reactivated. */
    run: <T>(
      fn: (
        coordinator: ContactWriteCoordinator,
        store: DurableObjectJournalStore,
        storage: DurableObjectStorage,
      ) => Promise<T>,
    ): Promise<T> =>
      runInDurableObject(
        getWriteCoordinator(workerEnv.WRITE_COORDINATOR, config),
        (_instance, state) => {
          const store = new DurableObjectJournalStore(state.storage);
          return fn(
            newCoordinator(store, repository, {
              now: () => new Date(NOW),
              newOperationId,
            }),
            store,
            state.storage,
          );
        },
      ),
  };
}

async function fillNotes(): Promise<EnhanceContactInput> {
  return {
    contact_id: TARGET.contact_id,
    expected_record_version: await generateRecordVersion(TARGET),
    fill_fields: { notes: ENHANCED.notes },
    confirm: true,
  };
}

const rowsWith = (target: Contact) => [
  HEADER,
  ...[FIRST, target, LAST].map(contactRow),
];

describe("enhance over Durable Object storage and the Sheets adapter", () => {
  it("updates exactly the target's row; concurrent requests from one preview write once", async () => {
    const env = rig();
    const input = await fillNotes();

    const { results, entries } = await env.run(async (c, store) => ({
      results: await Promise.all([c.enhance(input), c.enhance(input)]),
      entries: await store.list(),
    }));

    expect(results).toEqual([
      expect.objectContaining({ outcome: "ENHANCED", contact: ENHANCED }),
      { ok: false, code: "STALE_CONTACT" },
    ]);
    expect(env.updates).toHaveLength(1);
    expect(env.updates[0]).toMatch(/!A3:H3$/);
    expect(env.sheet.rows).toEqual(rowsWith(ENHANCED));
    expect(entries).toEqual([
      expect.objectContaining({
        operation_type: "enhance",
        status: "SUCCEEDED",
        attempt_count: 1,
        expected_record_version: await generateRecordVersion(ENHANCED),
      }),
    ]);
  });

  it("marks a 403 FAILED and leaves the row unchanged", async () => {
    const env = rig(async () => jsonResponse(403, {}));
    const input = await fillNotes();

    const { result, entries } = await env.run(async (c, store) => ({
      result: await c.enhance(input),
      entries: await store.list(),
    }));

    expect(result).toMatchObject({ ok: false, code: "CONFIGURATION_ERROR" });
    expect(entries).toEqual([expect.objectContaining({ status: "FAILED" })]);
    expect(env.sheet.rows).toEqual(rowsWith(TARGET));
  });

  it.each<[string, UpdateFault]>([
    [
      "a timeout",
      async (apply) => {
        await apply();
        throw timeout();
      },
    ],
    [
      "a lost response",
      async (apply) => {
        await apply();
        throw new TypeError("Network connection lost.");
      },
    ],
    [
      "a 503",
      async (apply) => {
        await apply();
        return jsonResponse(503, {});
      },
    ],
  ])("%s after the update landed: SUCCEEDED, sent once", async (_l, fault) => {
    const env = rig(fault);
    const input = await fillNotes();

    const { result, entries } = await env.run(async (c, store) => ({
      result: await c.enhance(input),
      entries: await store.list(),
    }));

    expect(result).toMatchObject({ ok: true, contact: ENHANCED });
    expect(entries).toEqual([expect.objectContaining({ status: "SUCCEEDED" })]);
    expect(env.updates).toHaveLength(1);
    expect(env.sheet.rows).toEqual(rowsWith(ENHANCED));
  });

  it.each<[string, UpdateFault]>([
    [
      "a timeout",
      async () => {
        throw timeout();
      },
    ],
    [
      "a lost connection",
      async () => {
        throw new TypeError("Network connection lost.");
      },
    ],
    ["a 500", async () => jsonResponse(500, {})],
  ])(
    "%s without the update landing: UNRESOLVED, and still blocking after the object restarts",
    async (_l, fault) => {
      const env = rig(fault);
      const input = await fillNotes();

      expect(await env.run((c) => c.enhance(input))).toMatchObject({
        ok: false,
        code: "WRITE_UNRESOLVED",
      });
      await abortAllDurableObjects();
      const after = await env.run(async (c, store) => ({
        results: [await c.enhance(input), await c.add(ADD)],
        entries: await store.list(),
      }));

      const blocked = { ok: false, code: "WRITE_UNRESOLVED" };
      expect(after.results).toEqual([blocked, blocked]);
      expect(after.entries).toEqual([
        expect.objectContaining({ status: "UNRESOLVED", attempt_count: 1 }),
      ]);
      expect(env.updates).toHaveLength(1);
      expect(env.sheet.rows).toEqual(rowsWith(TARGET));
    },
  );
});

/** An enhancement request previewed against `contact`. */
async function requestFor(
  contact: Contact,
  fields: Pick<EnhanceContactInput, "fill_fields" | "replace_fields">,
): Promise<EnhanceContactInput> {
  return {
    contact_id: contact.contact_id,
    expected_record_version: await generateRecordVersion(contact),
    ...fields,
    confirm: true,
  };
}

const BLOCKED = { ok: false, code: "WRITE_UNRESOLVED" };
const NEVER = new Promise<never>(() => undefined);

describe("fill and replace semantics in the worksheet", () => {
  it("fills blanks, replaces only the selected field and preserves every other cell", async () => {
    const env = rig();

    const result = await env.run(async (c) =>
      c.enhance(
        await requestFor(TARGET, {
          fill_fields: { phone: "+1 555 0145", notes: "=1+1" },
          replace_fields: { company: "Replaced Ltd" },
        }),
      ),
    );

    const expected: Contact = {
      ...TARGET,
      phone: "+1 555 0145",
      company: "Replaced Ltd",
      notes: "=1+1",
      updated_at: NOW,
    };
    expect(result).toMatchObject({
      ok: true,
      contact: expected,
      changed_fields: ["phone", "company", "notes"],
    });
    expect(env.sheet.rows).toEqual(rowsWith(expected));
    const [write] = env.writes();
    expect(new URL(write?.url ?? "").searchParams.get("valueInputOption")).toBe(
      "RAW",
    );
  });

  it.each<[string, string, () => Promise<unknown>]>([
    [
      "a fill of a populated field, even beside a valid fill",
      "FILL_TARGET_POPULATED",
      () =>
        requestFor(TARGET, {
          fill_fields: { company: "Other Ltd", notes: "Valid" },
        }),
    ],
    [
      "a replacement of a blank field",
      "REPLACE_TARGET_BLANK",
      () => requestFor(TARGET, { replace_fields: { notes: "Valid" } }),
    ],
    [
      "a no-op",
      "NO_EFFECTIVE_CHANGES",
      () => requestFor(TARGET, { replace_fields: { company: TARGET.company } }),
    ],
    [
      "a stale preview",
      "STALE_CONTACT",
      () =>
        requestFor(
          { ...TARGET, company: "Before An Edit" },
          { fill_fields: { notes: "Valid" } },
        ),
    ],
    [
      "a missing contact",
      "CONTACT_NOT_FOUND",
      () => requestFor(testContact(3), { fill_fields: { notes: "Valid" } }),
    ],
    [
      "confirm: false",
      "VALIDATION_ERROR",
      async () => ({ ...(await fillNotes()), confirm: false }),
    ],
    [
      "no confirmation",
      "VALIDATION_ERROR",
      async () => {
        const { confirm: _confirm, ...rest } = await fillNotes();
        return rest;
      },
    ],
  ])(
    "%s: %s, with nothing sent or journaled",
    async (_label, code, request) => {
      const env = rig();
      const input = (await request()) as EnhanceContactInput;

      const { result, entries } = await env.run(async (c, store) => ({
        result: await c.enhance(input),
        entries: await store.list(),
      }));

      expect(result).toMatchObject({ ok: false, code });
      expect(env.writes()).toEqual([]);
      expect(entries).toEqual([]);
      expect(env.sheet.rows).toEqual(rowsWith(TARGET));
    },
  );
});

describe("concurrent enhancements", () => {
  it("different changes from one preview: the first is kept, the rest are stale, and a fresh preview builds on it", async () => {
    const env = rig(async (apply) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return apply();
    });
    const requests = await Promise.all([
      fillNotes(),
      requestFor(TARGET, { fill_fields: { notes: "Would overwrite" } }),
      requestFor(TARGET, { fill_fields: { phone: "+1 555 0101" } }),
      requestFor(TARGET, { replace_fields: { company: "Late Ltd" } }),
    ]);

    const results = await env.run((c) =>
      Promise.all(requests.map((request) => c.enhance(request))),
    );

    const stale = { ok: false, code: "STALE_CONTACT" };
    expect(results).toEqual([
      expect.objectContaining({ ok: true, contact: ENHANCED }),
      stale,
      stale,
      stale,
    ]);
    expect(env.updates).toHaveLength(1);
    expect(env.sheet.rows).toEqual(rowsWith(ENHANCED));

    const retried = await requestFor(ENHANCED, {
      fill_fields: { phone: "+1 555 0101" },
    });
    expect(await env.run((c) => c.enhance(retried))).toMatchObject({
      ok: true,
      changed_fields: ["phone"],
    });
    expect(env.sheet.rows).toEqual(
      rowsWith({ ...ENHANCED, phone: "+1 555 0101" }),
    );
  });

  it("different targets and an add: updates never overlap and every change is kept", async () => {
    let inFlight = 0;
    let most = 0;
    const env = rig(async (apply) => {
      inFlight += 1;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      const response = await apply();
      inFlight -= 1;
      return response;
    });
    const fields = { fill_fields: { notes: "Concurrent" } };
    const requests = await Promise.all(
      [FIRST, TARGET, LAST].map((contact) => requestFor(contact, fields)),
    );

    const results = await env.run((c) =>
      Promise.all([...requests.map((r) => c.enhance(r)), c.add(ADD)]),
    );

    expect(results.map((r) => r.ok)).toEqual([true, true, true, true]);
    expect(most).toBe(1);
    expect(env.sheet.rows.slice(0, 4)).toEqual([
      HEADER,
      ...[FIRST, TARGET, LAST].map((contact) =>
        contactRow({ ...contact, notes: "Concurrent", updated_at: NOW }),
      ),
    ]);
    expect(env.sheet.rows).toHaveLength(5);
  });
});

describe("enhancement journal at the dispatch boundary", () => {
  it("is durably PENDING with attempt_count 0, then 1 before the update is sent", async () => {
    let readStorage: () => Promise<JournalEntry[]> = async () => [];
    let atDispatch: JournalEntry[] = [];
    const env = rig(async (apply) => {
      atDispatch = await readStorage();
      return apply();
    });
    const puts: [string, number][] = [];
    const input = await fillNotes();

    await env.run(async (c, store, storage) => {
      // Straight from durable storage, not from the coordinator.
      readStorage = async () => [
        ...(
          await storage.list<JournalEntry>({ prefix: JOURNAL_KEY_PREFIX })
        ).values(),
      ];
      const put = store.put.bind(store);
      vi.spyOn(store, "put").mockImplementation(async (entry) => {
        await put(entry);
        puts.push([entry.status, entry.attempt_count]);
      });
      return c.enhance(input);
    });

    expect(atDispatch).toEqual([
      expect.objectContaining({
        operation_type: "enhance",
        status: "PENDING",
        attempt_count: 1,
        contact_id: TARGET.contact_id,
        expected_record_version: await generateRecordVersion(ENHANCED),
        observations: [],
      }),
    ]);
    expect(puts).toEqual([
      ["PENDING", 0],
      ["PENDING", 1],
      ["SUCCEEDED", 1],
    ]);
  });
});

describe("enhancement reconciliation evidence", () => {
  it("a 503 with a target that matches neither version: UNRESOLVED, not resent", async () => {
    const edited = { ...ENHANCED, company: "Edited Elsewhere" };
    const env = rig(async () => {
      env.sheet.rows[2] = contactRow(edited);
      return jsonResponse(503, {});
    });
    const input = await fillNotes();

    const { result, entries } = await env.run(async (c, store) => ({
      result: await c.enhance(input),
      entries: await store.list(),
    }));

    expect(result).toMatchObject(BLOCKED);
    expect(entries).toEqual([
      expect.objectContaining({
        status: "UNRESOLVED",
        observations: [
          expect.objectContaining({
            contact_found: true,
            observed_record_version: await generateRecordVersion(edited),
          }),
        ],
      }),
    ]);
    expect(env.updates).toHaveLength(1);
    expect(env.sheet.rows).toEqual(rowsWith(edited));
  });

  it("a failed reconciliation read decides nothing: PENDING blocks until a read proves success", async () => {
    const env = rig(async (apply) => {
      await apply();
      env.state.readsFail = true;
      throw timeout();
    });
    const input = await fillNotes();
    const statuses = () =>
      env.run(async (_c, store) => (await store.list()).map((e) => e.status));

    expect(await env.run((c) => c.enhance(input))).toMatchObject(BLOCKED);
    expect(await statuses()).toEqual(["PENDING"]);
    await abortAllDurableObjects();
    expect(await env.run((c) => c.add(ADD))).toEqual(BLOCKED);
    expect(await statuses()).toEqual(["PENDING"]);

    env.state.readsFail = false;
    expect(await env.run((c) => c.add(ADD))).toMatchObject({ ok: true });
    expect(await statuses()).toEqual(["SUCCEEDED", "SUCCEEDED"]);
    expect(env.updates).toHaveLength(1);
  });
});

describe("coordinator interrupted mid-update, then restarted", () => {
  /** Aborts the object while its update request is in flight. */
  async function interrupt(landed: boolean) {
    const reached = deferred();
    const env = rig(async (apply) => {
      if (landed) {
        await apply();
      }
      reached.resolve();
      return NEVER;
    });
    const input = await fillNotes();
    await env.run(async (c) => {
      void c.enhance(input);
      await reached.promise;
    });
    await abortAllDurableObjects();
    expect(await env.run((_c, store) => store.list())).toEqual([
      expect.objectContaining({ status: "PENDING", attempt_count: 1 }),
    ]);
    return { env, input };
  }

  it("an update that landed becomes SUCCEEDED before the next write, and is not resent", async () => {
    const { env, input } = await interrupt(true);

    expect(await env.run((c) => c.add(ADD))).toMatchObject({ ok: true });
    // The interrupted request, repeated, is judged against the new version.
    expect(await env.run((c) => c.enhance(input))).toEqual({
      ok: false,
      code: "STALE_CONTACT",
    });

    const entries = await env.run((_c, store) => store.list());
    expect(entries.map((e) => e.status)).toEqual(["SUCCEEDED", "SUCCEEDED"]);
    expect(env.updates).toHaveLength(1);
  });

  it("an update with no evidence becomes UNRESOLVED, and blocks every write even after it lands late", async () => {
    const { env, input } = await interrupt(false);

    expect(await env.run((c) => c.add(ADD))).toEqual(BLOCKED);
    const unresolved = await env.run((_c, store) => store.list());
    expect(unresolved).toEqual([
      expect.objectContaining({ status: "UNRESOLVED", resolution: null }),
    ]);

    env.sheet.rows[2] = contactRow(ENHANCED);
    const other = await requestFor(LAST, { fill_fields: { notes: "x" } });
    for (let restart = 0; restart < 2; restart++) {
      await abortAllDurableObjects();
      expect(await env.run((c) => c.enhance(input))).toEqual(BLOCKED);
      expect(await env.run((c) => c.enhance(other))).toEqual(BLOCKED);
      expect(await env.run((c) => c.add(ADD))).toEqual(BLOCKED);
    }
    expect(await env.run((_c, store) => store.list())).toEqual(unresolved);
    expect(env.updates).toHaveLength(1);
    expect(env.writes()).toEqual([]);
  });
});

describe("the three tools over one register", () => {
  const openClients: Client[] = [];
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(async () => {
    await Promise.all(openClients.splice(0).map((c) => c.close()));
    vi.restoreAllMocks();
  });

  async function connect(env: ReturnType<typeof rig>) {
    const handle = createMcpRequestHandler({
      contactRepository: () => env.repository,
      contactWriter: () => ({
        addContact: (input) => env.run((c) => c.add(input)),
        enhanceContact: (input) => env.run((c) => c.enhance(input)),
      }),
    });
    const client = new Client({ name: "reliability-test", version: "0.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), {
        fetch: (input, init) => handle(new Request(input, init)),
      }),
    );
    openClients.push(client);
    return client;
  }

  /** The duplicate preview is where a client gets `record_version`. */
  async function previewThenEnhance(client: Client) {
    const preview = await client.callTool({
      name: ADD_CONTACT_TOOL,
      arguments: {
        idempotency_key: "45000000-0000-4000-8000-000000000001",
        name: TARGET.name,
        email: TARGET.email,
        notes: ENHANCED.notes,
      },
    });
    const { outcome, candidates } = preview.structuredContent as {
      outcome: string;
      candidates: { contact: Contact; record_version: string }[];
    };
    expect(outcome).toBe("DUPLICATE_CONTACT");
    const [candidate] = candidates;
    return client.callTool({
      name: ENHANCE_CONTACT_TOOL,
      arguments: {
        contact_id: candidate?.contact.contact_id,
        expected_record_version: candidate?.record_version,
        fill_fields: { notes: ENHANCED.notes },
        confirm: true,
      },
    });
  }

  const search = async (client: Client) =>
    (
      await client.callTool({
        name: SEARCH_CONTACTS_TOOL,
        arguments: { query: TARGET.email },
      })
    ).structuredContent;

  it("add_contact's duplicate preview feeds a confirmed enhancement, and search reads the result", async () => {
    const env = rig();
    const client = await connect(env);

    expect((await previewThenEnhance(client)).structuredContent).toMatchObject({
      outcome: "ENHANCED",
      written: true,
      contact: ENHANCED,
      changed_fields: ["notes"],
    });
    expect(await search(client)).toEqual({ contacts: [ENHANCED], count: 1 });
  });

  it("while an enhancement is UNRESOLVED, add is blocked and search still works", async () => {
    const env = rig(async () => {
      throw timeout();
    });
    const client = await connect(env);

    const unresolved = await previewThenEnhance(client);
    expect(unresolved.isError).toBe(true);
    expect(JSON.stringify(unresolved.content)).toContain("WRITE_UNRESOLVED");
    const add = await client.callTool({
      name: ADD_CONTACT_TOOL,
      arguments: { ...ADD },
    });
    expect(add.isError).toBe(true);
    expect(JSON.stringify(add.content)).toContain("WRITE_UNRESOLVED");
    expect(await search(client)).toEqual({ contacts: [TARGET], count: 1 });
  });
});
