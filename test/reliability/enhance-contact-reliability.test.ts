/**
 * The enhancement workflow composed as the Durable Object composes it
 * (issue #43): `ContactWriteCoordinator` with the journal in real
 * SQLite-backed object storage and the Google Sheets adapter over an
 * in-memory Sheets API, with faults injected into the HTTP update request.
 * No network access or credentials are involved.
 */
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { env as workerEnv } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { ContactWriteCoordinator } from "../../src/application/writes/write-coordinator";
import { getWriteCoordinator } from "../../src/coordinator/identity";
import { DurableObjectJournalStore } from "../../src/coordinator/journal-store";
import {
  type Contact,
  type EnhanceContactInput,
  generateRecordVersion,
} from "../../src/domain/contacts";
import { GoogleSheetsContactRepository } from "../../src/sheets/google-sheets-contact-repository";
import "../../src/index";
import { newCoordinator, sequentialIds, testAdd } from "../helpers/coordinator";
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
  const repository = new GoogleSheetsContactRepository({
    config,
    tokenProvider: testTokenProvider(),
    sleep: async () => undefined,
    fetch: async (url: string, init: RequestInit) => {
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
    /** Runs `fn` in the object with a new coordinator, as if reactivated. */
    run: <T>(
      fn: (
        coordinator: ContactWriteCoordinator,
        store: DurableObjectJournalStore,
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
