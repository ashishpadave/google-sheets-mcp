/**
 * The write coordinator Durable Object in local workerd: its binding and
 * deterministic identity, the journal in real SQLite-backed Durable Object
 * storage, survival of the journal and the write block across eviction, and
 * failure injection with the object aborted mid-write. A deployed test is still needed to confirm
 * Cloudflare's guarantees across eviction and redeployment (ADR-004).
 */
import {
  abortAllDurableObjects,
  evictDurableObject,
  runInDurableObject,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { JournalStoreError } from "../../src/application/writes/journal-store";
import {
  getWriteCoordinator,
  writeCoordinatorName,
} from "../../src/coordinator/identity";
import {
  DurableObjectJournalStore,
  journalKey,
} from "../../src/coordinator/journal-store";
import type { WriteCoordinator } from "../../src/coordinator/write-coordinator-object";
import { hashAddPayload } from "../../src/domain/journal";
import "../../src/index";
import {
  newCoordinator,
  ScriptedRepository,
  type TestAdd,
  testAdd,
} from "../helpers/coordinator";
import {
  INTERRUPTION_CASES,
  runInterruptionCase,
} from "../helpers/interruption";
import { TEST_SHEET_NAME, TEST_SPREADSHEET_ID } from "../helpers/sheets";

const CONFIG = {
  spreadsheetId: TEST_SPREADSHEET_ID,
  sheetName: TEST_SHEET_NAME,
};

let objectCounter = 0;
/** A coordinator object of its own for one test. */
function freshStub(): DurableObjectStub<WriteCoordinator> {
  objectCounter += 1;
  return getWriteCoordinator(env.WRITE_COORDINATOR, {
    spreadsheetId: TEST_SPREADSHEET_ID,
    sheetName: `Test sheet ${objectCounter} ${crypto.randomUUID()}`,
  });
}

function addWrite(n: number): TestAdd {
  const key = `40000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
  return testAdd(key, {
    name: `Test Person ${n}`,
    email: `person${n}@example.com`,
    company: "Example Ltd",
  });
}

describe("write coordinator identity", () => {
  it("is derived only from the configured spreadsheet ID and worksheet name", () => {
    expect(writeCoordinatorName(CONFIG)).toBe(
      JSON.stringify([TEST_SPREADSHEET_ID, TEST_SHEET_NAME]),
    );
    // Stable: the same configuration always gives the same name and object.
    expect(writeCoordinatorName({ ...CONFIG })).toBe(
      writeCoordinatorName(CONFIG),
    );
    expect(
      getWriteCoordinator(env.WRITE_COORDINATOR, CONFIG).id.equals(
        env.WRITE_COORDINATOR.idFromName(writeCoordinatorName(CONFIG)),
      ),
    ).toBe(true);
  });

  it("addresses a different object for a different spreadsheet or worksheet", () => {
    const id = getWriteCoordinator(env.WRITE_COORDINATOR, CONFIG).id;
    const otherSheet = getWriteCoordinator(env.WRITE_COORDINATOR, {
      ...CONFIG,
      sheetName: "Other",
    }).id;
    const otherSpreadsheet = getWriteCoordinator(env.WRITE_COORDINATOR, {
      ...CONFIG,
      spreadsheetId: `${TEST_SPREADSHEET_ID}x`,
    }).id;

    expect(id.equals(otherSheet)).toBe(false);
    expect(id.equals(otherSpreadsheet)).toBe(false);
  });

  it("keeps the two values unambiguous", () => {
    expect(
      writeCoordinatorName({ spreadsheetId: "a", sheetName: '","b' }),
    ).not.toBe(writeCoordinatorName({ spreadsheetId: 'a","', sheetName: "b" }));
  });
});

describe("WriteCoordinator Durable Object", () => {
  it("refuses writes without valid configuration and journals nothing", async () => {
    const stub = freshStub();

    await expect(stub.addContact(addWrite(1).input)).resolves.toEqual({
      ok: false,
      code: "CONFIGURATION_ERROR",
    });
    await expect(
      stub.enhanceContact({
        contact_id: addWrite(1).contact.contact_id,
        expected_record_version: "a".repeat(64),
        fill_fields: { notes: "Synthetic note" },
        confirm: true,
      }),
    ).resolves.toEqual({ ok: false, code: "CONFIGURATION_ERROR" });
    const keys = await runInDurableObject(stub, async (_instance, state) => [
      ...(await state.storage.list()).keys(),
    ]);
    expect(keys).toEqual([]);
  });
});

describe("journal in Durable Object storage", () => {
  it("round-trips and deletes entries durably", async () => {
    const stub = freshStub();
    const write = addWrite(1);
    const entry = {
      operation_id: "50000000-0000-4000-8000-000000000001",
      operation_type: "add" as const,
      status: "PENDING" as const,
      contact_id: write.contact.contact_id,
      idempotency_key: write.input.idempotency_key,
      payload_hash: await hashAddPayload(write.contact),
      created_at: "2026-12-23T10:00:00.000Z",
      updated_at: "2026-12-23T10:00:00.000Z",
      attempt_count: 1,
      observations: [],
      resolution: null,
    };

    await runInDurableObject(stub, async (_instance, state) => {
      const store = new DurableObjectJournalStore(state.storage);
      await store.put(entry);
      expect(await store.list()).toEqual([entry]);
      expect(await state.storage.get(journalKey(entry.operation_id))).toEqual(
        entry,
      );
      await store.delete([entry.operation_id]);
      expect(await store.list()).toEqual([]);
    });
  });

  it("deletes a full batch of 128 entries in one call", async () => {
    const stub = freshStub();
    const write = addWrite(1);
    const payload_hash = await hashAddPayload(write.contact);
    const ids = Array.from(
      { length: 128 },
      (_, n) => `70000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`,
    );

    await runInDurableObject(stub, async (_instance, state) => {
      const store = new DurableObjectJournalStore(state.storage);
      for (const operation_id of ids) {
        await store.put({
          operation_id,
          operation_type: "add",
          status: "SUCCEEDED",
          contact_id: write.contact.contact_id,
          idempotency_key: write.input.idempotency_key,
          payload_hash,
          created_at: "2026-10-01T00:00:00.000Z",
          updated_at: "2026-10-01T00:00:00.000Z",
          attempt_count: 1,
          observations: [],
          resolution: null,
        });
      }
      await store.delete(ids);
      expect(await store.list()).toEqual([]);
    });
  });

  it("refuses to store an invalid entry", async () => {
    const stub = freshStub();

    await runInDurableObject(stub, async (_instance, state) => {
      const store = new DurableObjectJournalStore(state.storage);
      await expect(store.put({ operation_id: "x" } as never)).rejects.toThrow();
      expect((await state.storage.list()).size).toBe(0);
    });
  });

  it("reports an unreadable entry instead of skipping or removing it", async () => {
    const stub = freshStub();

    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put(
        journalKey("50000000-0000-4000-8000-000000000009"),
        {
          status: "UNRESOLVED",
        },
      );
      const store = new DurableObjectJournalStore(state.storage);
      await expect(store.list()).rejects.toBeInstanceOf(JournalStoreError);
      // Still there, so writes stay blocked.
      expect((await state.storage.list()).size).toBe(1);

      const result = await newCoordinator(store, new ScriptedRepository()).add(
        addWrite(1).input,
      );
      expect(result).toEqual({ ok: false, code: "INTERNAL_ERROR" });
    });
  });

  it("serializes concurrent writes over real storage", async () => {
    const stub = freshStub();
    const repository = new ScriptedRepository();
    let inFlight = 0;
    let maxInFlight = 0;
    repository.beforeAppend = async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
    };

    const results = await runInDurableObject(stub, async (_instance, state) => {
      const coordinator = newCoordinator(
        new DurableObjectJournalStore(state.storage),
        repository,
      );
      return Promise.all(
        [1, 2, 3, 4].map((n) => coordinator.add(addWrite(n).input)),
      );
    });

    expect(results.every((result) => result.ok)).toBe(true);
    expect(maxInFlight).toBe(1);
    expect(repository.append).toHaveBeenCalledTimes(4);
  });

  it("runs the add_contact checks and append in one critical section over real storage", async () => {
    const stub = freshStub();
    const repository = new ScriptedRepository();
    repository.beforeAppend = async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    };
    const write = addWrite(1);
    const sameEmail = testAdd("40000000-0000-4000-8000-0000000000aa", {
      name: "Same Email",
      email: write.input.email,
    });

    const { results, entries } = await runInDurableObject(
      stub,
      async (_instance, state) => {
        const store = new DurableObjectJournalStore(state.storage);
        const coordinator = newCoordinator(store, repository);
        const results = await Promise.all([
          coordinator.add(write.input),
          coordinator.add(write.input),
          coordinator.add(sameEmail.input),
          coordinator.add({ ...write.input, name: "Changed Name" }),
        ]);
        return { results, entries: await store.list() };
      },
    );

    expect(results.map((r) => (r.ok ? r.outcome : r.code))).toEqual([
      "CREATED",
      "IDEMPOTENT_REPLAY",
      "DUPLICATE_CONTACT",
      "IDEMPOTENCY_CONFLICT",
    ]);
    expect(repository.append).toHaveBeenCalledTimes(1);
    expect(entries).toEqual([
      expect.objectContaining({
        status: "SUCCEEDED",
        contact_id: write.contact.contact_id,
      }),
    ]);
  });

  it("keeps an UNRESOLVED entry and the write block across eviction", async () => {
    const stub = freshStub();
    const repository = new ScriptedRepository();
    repository.appendBehaviours = ["ambiguous-not-applied"];
    const write = addWrite(1);

    const first = await runInDurableObject(stub, async (_instance, state) =>
      newCoordinator(
        new DurableObjectJournalStore(state.storage),
        repository,
      ).add(write.input),
    );
    expect(first).toMatchObject({ ok: false, code: "WRITE_UNRESOLVED" });

    await evictDurableObject(stub);
    // The delayed write lands while the object is gone.
    repository.contacts.push(structuredClone(write.contact));

    const after = await runInDurableObject(stub, async (_instance, state) => {
      const store = new DurableObjectJournalStore(state.storage);
      const result = await newCoordinator(store, repository).add(
        addWrite(2).input,
      );
      return { result, entries: await store.list() };
    });

    expect(after.result).toEqual({ ok: false, code: "WRITE_UNRESOLVED" });
    expect(after.entries).toHaveLength(1);
    expect(after.entries[0]).toMatchObject({
      status: "UNRESOLVED",
      resolution: null,
    });
    expect(repository.append).toHaveBeenCalledTimes(1);
  });

  it("reconciles a PENDING entry left by an interrupted object before the next write", async () => {
    const stub = freshStub();
    const repository = new ScriptedRepository();
    const interrupted = addWrite(1);
    // The state an object leaves when it dies after dispatching an append
    // that landed, before recording the outcome: PENDING, attempt 1.
    await runInDurableObject(stub, async (_instance, state) => {
      await new DurableObjectJournalStore(state.storage).put({
        operation_id: "50000000-0000-4000-8000-000000000002",
        operation_type: "add",
        status: "PENDING",
        contact_id: interrupted.contact.contact_id,
        idempotency_key: interrupted.input.idempotency_key,
        payload_hash: await hashAddPayload(interrupted.contact),
        created_at: "2026-12-23T09:00:00.000Z",
        updated_at: "2026-12-23T09:00:00.000Z",
        attempt_count: 1,
        observations: [],
        resolution: null,
      });
    });
    repository.contacts.push(structuredClone(interrupted.contact));
    await evictDurableObject(stub);

    const after = await runInDurableObject(stub, async (_instance, state) => {
      const store = new DurableObjectJournalStore(state.storage);
      const before = await store.list();
      const result = await newCoordinator(store, repository).add(
        addWrite(2).input,
      );
      return { before, result, entries: await store.list() };
    });

    expect(after.before).toEqual([
      expect.objectContaining({ status: "PENDING", attempt_count: 1 }),
    ]);
    expect(after.result.ok).toBe(true);
    const statuses = after.entries.map((entry) => [
      entry.contact_id,
      entry.status,
    ]);
    expect(statuses).toEqual(
      expect.arrayContaining([
        [interrupted.contact.contact_id, "SUCCEEDED"],
        [addWrite(2).contact.contact_id, "SUCCEEDED"],
      ]),
    );
    // Reconciliation only read: the interrupted append was not sent again.
    expect(repository.append).toHaveBeenCalledTimes(1);
    expect(repository.append).toHaveBeenCalledWith(
      expect.objectContaining({ contact_id: addWrite(2).contact.contact_id }),
    );
  });
});

describe("failure injection in Durable Object storage", () => {
  it.each(INTERRUPTION_CASES)(
    "recovers an add interrupted $name after an abort, before any new write",
    (testCase) => {
      const config = {
        spreadsheetId: TEST_SPREADSHEET_ID,
        sheetName: `Interrupted ${crypto.randomUUID()}`,
      };
      let stub = getWriteCoordinator(env.WRITE_COORDINATOR, config);
      return runInterruptionCase(testCase, {
        withStore: (fn) =>
          runInDurableObject(stub, (_instance, state) =>
            fn(new DurableObjectJournalStore(state.storage)),
          ),
        // A hard abort, as on a crash: eviction would wait for the dead
        // coordinator's never-settling step to drain. Stubs do not survive
        // an abort, so the object is addressed again from the same
        // configuration, through the deterministic identity.
        restart: async () => {
          await abortAllDurableObjects();
          stub = getWriteCoordinator(env.WRITE_COORDINATOR, config);
        },
      });
    },
  );
});
