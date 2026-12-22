import { describe, expect, it } from "vitest";
import {
  JOURNAL_PRUNE_BATCH_LIMIT,
  JOURNAL_RETENTION_MS,
  selectPrunableEntries,
} from "../../src/application/writes/journal-retention";
import { SerialQueue } from "../../src/application/writes/serial-queue";
import {
  hashAddPayload,
  type JournalEntry,
  journalEntrySchema,
} from "../../src/domain/journal";
import {
  deferred,
  MemoryJournalStore,
  newCoordinator,
  ScriptedRepository,
  steppingClock,
  type TestAdd,
  testAdd,
} from "../helpers/coordinator";
import {
  INTERRUPTION_CASES,
  runInterruptionCase,
} from "../helpers/interruption";
import {
  type AddContactInput,
  generateRecordVersion,
} from "../../src/domain/contacts";
import { testContact } from "../helpers/sheets";

/** A valid add for contact `n`, with a distinct idempotency key. */
function addWrite(n: number): TestAdd {
  const key = `10000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
  return testAdd(key, {
    name: `Synthetic Person ${n}`,
    email: `synthetic${n}@example.com`,
    phone: "+44 20 7946 0000",
    company: "Example Ltd",
    notes: `Synthetic note ${n}`,
  });
}

/** A stored entry, as the coordinator would have left it. */
async function storedEntry(
  write: TestAdd,
  overrides: Partial<JournalEntry> = {},
): Promise<JournalEntry> {
  return journalEntrySchema.parse({
    operation_id: "20000000-0000-4000-8000-000000000001",
    operation_type: "add",
    status: "PENDING",
    contact_id: write.contact.contact_id,
    idempotency_key: write.input.idempotency_key,
    payload_hash: await hashAddPayload(write.contact),
    created_at: "2026-12-20T09:00:00.000Z",
    updated_at: "2026-12-20T09:00:00.000Z",
    attempt_count: 1,
    observations: [],
    resolution: null,
    ...overrides,
  });
}

describe("SerialQueue", () => {
  it("runs tasks one at a time, in order, across awaits", async () => {
    const queue = new SerialQueue();
    const events: string[] = [];
    let running = 0;
    let maxRunning = 0;
    const task = (name: string) => async () => {
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      events.push(`start ${name}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
      events.push(`end ${name}`);
      running -= 1;
      return name;
    };

    const results = await Promise.all([
      queue.run(task("a")),
      queue.run(task("b")),
      queue.run(task("c")),
    ]);

    expect(results).toEqual(["a", "b", "c"]);
    expect(maxRunning).toBe(1);
    expect(events).toEqual([
      "start a",
      "end a",
      "start b",
      "end b",
      "start c",
      "end c",
    ]);
  });

  it("releases the queue when a task throws or rejects", async () => {
    const queue = new SerialQueue();
    const failed = queue.run(async () => {
      throw new Error("boom");
    });
    const next = queue.run(async () => "next ran");

    await expect(failed).rejects.toThrow("boom");
    await expect(next).resolves.toBe("next ran");
  });
});

describe("ContactWriteCoordinator: definite outcomes", () => {
  it("journals PENDING durably before dispatch, then SUCCEEDED", async () => {
    const journal = new MemoryJournalStore();
    const repository = new ScriptedRepository();
    const atDispatch: JournalEntry[][] = [];
    repository.beforeAppend = async () => {
      atDispatch.push(await journal.list());
    };
    const write = addWrite(1);

    const result = await newCoordinator(journal, repository).add(write.input);

    // The stepping clock: the retention check reads 10:00:00, created_at 10:00:01.
    const created = {
      ...write.contact,
      created_at: "2026-12-23T10:00:01.000Z",
    };
    expect(result).toEqual({
      ok: true,
      outcome: "CREATED",
      operation_id: "00000000-0000-4000-8000-000000000001",
      contact: created,
    });
    // At the moment of dispatch the stored entry was PENDING, attempt 1.
    expect(atDispatch).toHaveLength(1);
    expect(atDispatch[0]).toHaveLength(1);
    expect(atDispatch[0]?.[0]).toMatchObject({
      status: "PENDING",
      attempt_count: 1,
    });
    // PENDING with attempt 0 was persisted first, then attempt 1, then the outcome.
    expect(journal.puts.map((p) => [p.status, p.attempt_count])).toEqual([
      ["PENDING", 0],
      ["PENDING", 1],
      ["SUCCEEDED", 1],
    ]);
    expect(journal.only()).toMatchObject({
      operation_type: "add",
      status: "SUCCEEDED",
      contact_id: write.contact.contact_id,
      idempotency_key: write.input.idempotency_key,
      payload_hash: await hashAddPayload(created),
      attempt_count: 1,
      resolution: null,
    });
    expect(repository.append).toHaveBeenCalledTimes(1);
    expect(repository.contacts).toEqual([created]);
  });

  it("marks a definite rejection FAILED and returns its safe code", async () => {
    const journal = new MemoryJournalStore();
    const repository = new ScriptedRepository();
    repository.appendBehaviours = ["reject"];

    const result = await newCoordinator(journal, repository).add(
      addWrite(1).input,
    );

    expect(result).toEqual({
      ok: false,
      code: "CONFIGURATION_ERROR",
      operation_id: "00000000-0000-4000-8000-000000000001",
    });
    expect(journal.only()).toMatchObject({
      status: "FAILED",
      attempt_count: 1,
    });
    expect(repository.append).toHaveBeenCalledTimes(1);
    expect(repository.findById).not.toHaveBeenCalled();
  });

  it("does not block later writes after a FAILED write", async () => {
    const journal = new MemoryJournalStore();
    const repository = new ScriptedRepository();
    repository.appendBehaviours = ["reject"];
    const coordinator = newCoordinator(journal, repository);

    await coordinator.add(addWrite(1).input);
    const second = await coordinator.add(addWrite(2).input);

    expect(second.ok).toBe(true);
  });

  it.each([
    ["a non-object", "not a write"],
    ["a missing idempotency key", { name: "Synthetic Person 1" }],
    [
      "an idempotency key that is not a UUID",
      { ...addWrite(1).input, idempotency_key: "not-a-uuid" },
    ],
    ["no email and no phone", { ...addWrite(1).input, email: "", phone: "" }],
    ["an invalid email", { ...addWrite(1).input, email: "not an email" }],
    [
      "a server-managed field",
      { ...addWrite(1).input, contact_id: addWrite(1).contact.contact_id },
    ],
    ["an unknown key", { ...addWrite(1).input, extra: "value" }],
  ])(
    "rejects %s before reading or journaling anything",
    async (_label, request) => {
      const journal = new MemoryJournalStore();
      const repository = new ScriptedRepository();

      const result = await newCoordinator(journal, repository).add(
        request as AddContactInput,
      );

      expect(result).toEqual({ ok: false, code: "VALIDATION_ERROR" });
      expect(journal.entries.size).toBe(0);
      expect(repository.findAll).not.toHaveBeenCalled();
      expect(repository.append).not.toHaveBeenCalled();
    },
  );

  it("normalizes the request again with the add_contact schema", async () => {
    const journal = new MemoryJournalStore();
    const repository = new ScriptedRepository();
    const write = addWrite(1);

    const result = await newCoordinator(journal, repository).add({
      ...write.input,
      idempotency_key: write.input.idempotency_key.toUpperCase(),
      name: `  ${write.input.name}  `,
      email: ` ${write.input.email.toUpperCase()} `,
    });

    expect(result).toMatchObject({
      ok: true,
      outcome: "CREATED",
      contact: { ...write.contact, created_at: expect.any(String) },
    });
  });
});

describe("ContactWriteCoordinator: add_contact rules", () => {
  it("returns the stored contact for a retry with the same key and payload, without appending", async () => {
    const journal = new MemoryJournalStore();
    const repository = new ScriptedRepository();
    const coordinator = newCoordinator(journal, repository);
    const write = addWrite(1);

    const first = await coordinator.add(write.input);
    const retry = await coordinator.add({
      ...write.input,
      idempotency_key: write.input.idempotency_key.toUpperCase(),
      email: ` ${write.input.email.toUpperCase()} `,
    });

    expect(first).toMatchObject({ ok: true, outcome: "CREATED" });
    expect(retry).toEqual({
      ok: true,
      outcome: "IDEMPOTENT_REPLAY",
      contact: repository.contacts[0],
    });
    expect(repository.append).toHaveBeenCalledTimes(1);
    expect(journal.entries.size).toBe(1);
  });

  it.each([
    ["name", { name: "Someone Else" }],
    ["email", { email: "someone.else@example.com" }],
    ["phone", { phone: "+44 20 7946 9999" }],
    ["company", { company: "Other Ltd" }],
    ["notes", { notes: "" }],
  ] as const)(
    "returns IDEMPOTENCY_CONFLICT without writing when the key is reused with a different %s",
    async (_field, change) => {
      const journal = new MemoryJournalStore();
      const repository = new ScriptedRepository();
      const write = addWrite(1);
      repository.contacts.push(structuredClone(write.contact));
      const before = structuredClone(repository.contacts);

      const result = await newCoordinator(journal, repository).add({
        ...write.input,
        ...change,
      });

      expect(result).toEqual({
        ok: false,
        code: "IDEMPOTENCY_CONFLICT",
        contact_id: write.contact.contact_id,
      });
      expect(repository.append).not.toHaveBeenCalled();
      expect(repository.update).not.toHaveBeenCalled();
      expect(repository.contacts).toEqual(before);
      expect(journal.entries.size).toBe(0);
    },
  );

  it("returns every email match with field previews, and changes nothing", async () => {
    const journal = new MemoryJournalStore();
    const repository = new ScriptedRepository();
    const first = testContact(1, {
      email: "shared@example.com",
      phone: "",
      company: "Example Ltd",
    });
    const unrelated = testContact(2, { email: "shared+crm@example.com" });
    const second = testContact(3, {
      email: "shared@example.com",
      notes: "Existing note",
    });
    repository.contacts.push(first, unrelated, second);
    const before = structuredClone(repository.contacts);
    const write = testAdd("10000000-0000-4000-8000-0000000000aa", {
      name: "Shared Person",
      email: "  Shared@EXAMPLE.com ",
      phone: "+44 20 7946 0000",
    });

    const result = await newCoordinator(journal, repository).add(write.input);

    expect(result).toMatchObject({ ok: false, code: "DUPLICATE_CONTACT" });
    if (result.ok || result.code !== "DUPLICATE_CONTACT") {
      throw new Error("expected DUPLICATE_CONTACT");
    }
    expect(result.candidates.map((c) => c.contact)).toEqual([first, second]);
    expect(result.candidates[0]?.fields).toMatchObject({
      name: { status: "different" },
      email: { status: "equal", proposed: "shared@example.com" },
      phone: { status: "missing", proposed: "+44 20 7946 0000" },
      company: { status: "not_proposed" },
      notes: { status: "not_proposed" },
    });
    expect(result.candidates[1]?.fields.notes).toEqual({
      status: "not_proposed",
      existing: "Existing note",
      proposed: "",
    });
    expect(result.candidates[0]?.record_version).toBe(
      await generateRecordVersion(first),
    );
    // No append, no update, no journal entry: nothing was written.
    expect(repository.append).not.toHaveBeenCalled();
    expect(repository.update).not.toHaveBeenCalled();
    expect(repository.contacts).toEqual(before);
    expect(journal.entries.size).toBe(0);
  });

  it.each([
    ["a dot difference", "s.hared@example.com"],
    ["plus-addressing", "shared+new@example.com"],
  ])("does not treat %s as a duplicate email", async (_label, email) => {
    const journal = new MemoryJournalStore();
    const repository = new ScriptedRepository();
    repository.contacts.push(testContact(1, { email: "shared@example.com" }));
    const write = testAdd("10000000-0000-4000-8000-0000000000ab", {
      name: "Another Person",
      email,
    });

    const result = await newCoordinator(journal, repository).add(write.input);

    expect(result).toMatchObject({ ok: true, outcome: "CREATED" });
    expect(repository.append).toHaveBeenCalledTimes(1);
  });

  it("does not detect phone-only duplicates", async () => {
    const journal = new MemoryJournalStore();
    const repository = new ScriptedRepository();
    repository.contacts.push(
      testContact(1, { email: "", phone: "+44 20 7946 0000" }),
    );
    const write = testAdd("10000000-0000-4000-8000-0000000000ac", {
      name: "Phone Person",
      phone: "+44 20 7946 0000",
    });

    const result = await newCoordinator(journal, repository).add(write.input);

    expect(result).toMatchObject({ ok: true, outcome: "CREATED" });
    expect(repository.append).toHaveBeenCalledTimes(1);
  });

  it("returns the safe code and journals nothing when the check read fails", async () => {
    const journal = new MemoryJournalStore();
    const repository = new ScriptedRepository();
    repository.failReads = true;

    const result = await newCoordinator(journal, repository).add(
      addWrite(1).input,
    );

    expect(result).toEqual({ ok: false, code: "UPSTREAM_UNAVAILABLE" });
    expect(journal.entries.size).toBe(0);
    expect(repository.append).not.toHaveBeenCalled();
  });

  it("checks after reconciling earlier entries and before journaling the add", async () => {
    const journal = new MemoryJournalStore();
    const repository = new ScriptedRepository();
    const events: string[] = [];
    const list = journal.list.bind(journal);
    journal.list = async () => {
      events.push("journal list");
      return list();
    };
    const put = journal.put.bind(journal);
    journal.put = async (entry) => {
      events.push(`journal ${entry.status} ${entry.attempt_count}`);
      return put(entry);
    };
    repository.findAll.mockImplementation(async () => {
      events.push("check read");
      return structuredClone(repository.contacts);
    });
    repository.beforeAppend = () => {
      events.push("append");
    };

    await newCoordinator(journal, repository).add(addWrite(1).input);

    expect(events).toEqual([
      "journal list",
      "check read",
      "journal PENDING 0",
      "journal PENDING 1",
      "append",
      "journal SUCCEEDED 1",
    ]);
  });

  it("returns an idempotent replay once an interrupted add for the same key reconciles to SUCCEEDED", async () => {
    const journal = new MemoryJournalStore();
    const repository = new ScriptedRepository();
    const interrupted = addWrite(1);
    await journal.put(await storedEntry(interrupted));
    repository.contacts.push(structuredClone(interrupted.contact));

    const result = await newCoordinator(journal, repository).add(
      interrupted.input,
    );

    expect(result).toEqual({
      ok: true,
      outcome: "IDEMPOTENT_REPLAY",
      contact: interrupted.contact,
    });
    expect(journal.only().status).toBe("SUCCEEDED");
    expect(repository.append).not.toHaveBeenCalled();
  });

  it("rejects a retry of an unresolved add with WRITE_UNRESOLVED, never appending again", async () => {
    const journal = new MemoryJournalStore();
    const repository = new ScriptedRepository();
    repository.appendBehaviours = ["ambiguous-not-applied"];
    const coordinator = newCoordinator(journal, repository);
    const write = addWrite(1);

    await coordinator.add(write.input);
    const retry = await coordinator.add(write.input);

    expect(retry).toEqual({ ok: false, code: "WRITE_UNRESOLVED" });
    expect(repository.append).toHaveBeenCalledTimes(1);
  });

  it("serializes concurrent adds: the second sees the first's row", async () => {
    const journal = new MemoryJournalStore();
    const repository = new ScriptedRepository();
    repository.beforeAppend = async () => {
      // Hold the "outbound fetch" open, as a real Sheets request would.
      await new Promise((resolve) => setTimeout(resolve, 5));
    };
    const coordinator = newCoordinator(journal, repository);
    const write = addWrite(1);
    const sameEmail = testAdd("10000000-0000-4000-8000-0000000000ad", {
      name: "Same Email",
      email: write.input.email,
    });

    const [created, replay, duplicate] = await Promise.all([
      coordinator.add(write.input),
      coordinator.add(write.input),
      coordinator.add(sameEmail.input),
    ]);

    expect(created).toMatchObject({ ok: true, outcome: "CREATED" });
    expect(replay).toMatchObject({ ok: true, outcome: "IDEMPOTENT_REPLAY" });
    expect(duplicate).toMatchObject({
      ok: false,
      code: "DUPLICATE_CONTACT",
      candidates: [{ contact: { contact_id: write.contact.contact_id } }],
    });
    expect(repository.append).toHaveBeenCalledTimes(1);
    expect(repository.contacts).toHaveLength(1);
  });
});

describe("ContactWriteCoordinator: serialization", () => {
  it("runs concurrent writes one at a time, each check-to-outcome section whole", async () => {
    const journal = new MemoryJournalStore();
    const repository = new ScriptedRepository();
    let inFlight = 0;
    let maxInFlight = 0;
    const order: string[] = [];
    repository.beforeAppend = async (contact) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      order.push(`dispatch ${contact.name}`);
      // Hold the "outbound fetch" open, as a real Sheets request would.
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
    };
    const coordinator = newCoordinator(journal, repository);

    const results = await Promise.all(
      [1, 2, 3, 4, 5].map((n) => coordinator.add(addWrite(n).input)),
    );

    expect(results.every((r) => r.ok)).toBe(true);
    expect(maxInFlight).toBe(1);
    expect(order).toEqual(
      [1, 2, 3, 4, 5].map((n) => `dispatch Synthetic Person ${n}`),
    );
    expect(repository.append).toHaveBeenCalledTimes(5);
  });

  it("does not start the next write's checks until the previous outcome is recorded", async () => {
    const journal = new MemoryJournalStore();
    const repository = new ScriptedRepository();
    const hold = deferred();
    const firstDispatched = deferred();
    repository.beforeAppend = async (contact) => {
      if (contact.name === "Synthetic Person 1") {
        firstDispatched.resolve();
        await hold.promise;
      }
    };
    const coordinator = newCoordinator(journal, repository);

    const first = coordinator.add(addWrite(1).input);
    await firstDispatched.promise;
    const listsBefore = journal.puts.length;
    const second = coordinator.add(addWrite(2).input);
    // Let the second call run as far as it can while the first is in flight.
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(journal.puts.length).toBe(listsBefore);
    expect(repository.append).toHaveBeenCalledTimes(1);

    hold.resolve();
    await expect(first).resolves.toMatchObject({ ok: true });
    await expect(second).resolves.toMatchObject({ ok: true });
  });

  it("releases the queue after a journal storage failure", async () => {
    const journal = new MemoryJournalStore();
    const repository = new ScriptedRepository();
    const coordinator = newCoordinator(journal, repository);
    journal.failNextPut = true;

    const [failed, next] = await Promise.all([
      coordinator.add(addWrite(1).input),
      coordinator.add(addWrite(2).input),
    ]);

    expect(failed).toEqual({ ok: false, code: "INTERNAL_ERROR" });
    expect(next.ok).toBe(true);
    // The failed write never reached the sheet.
    expect(repository.append).toHaveBeenCalledTimes(1);
  });

  it("never dispatches when the PENDING entry could not be stored", async () => {
    const journal = new MemoryJournalStore();
    const repository = new ScriptedRepository();
    journal.failNextPut = true;

    const result = await newCoordinator(journal, repository).add(
      addWrite(1).input,
    );

    expect(result).toEqual({ ok: false, code: "INTERNAL_ERROR" });
    expect(repository.append).not.toHaveBeenCalled();
    expect(journal.entries.size).toBe(0);
  });
});

describe("ContactWriteCoordinator: ambiguous outcomes", () => {
  it("reconciles an ambiguous append that landed to SUCCEEDED without retrying", async () => {
    const journal = new MemoryJournalStore();
    const repository = new ScriptedRepository();
    repository.appendBehaviours = ["ambiguous-applied"];
    const write = addWrite(1);

    const result = await newCoordinator(journal, repository).add(write.input);

    expect(result).toMatchObject({
      ok: true,
      outcome: "CREATED",
      contact: { contact_id: write.contact.contact_id },
    });
    expect(repository.append).toHaveBeenCalledTimes(1);
    expect(repository.findById).toHaveBeenCalledWith(write.contact.contact_id);
    const entry = journal.only();
    expect(entry.status).toBe("SUCCEEDED");
    expect(entry.observations).toHaveLength(1);
    expect(entry.observations[0]).toMatchObject({ contact_found: true });
  });

  it("treats an unexpected error after dispatch as ambiguous, not as failure", async () => {
    const journal = new MemoryJournalStore();
    const repository = new ScriptedRepository();
    repository.appendBehaviours = ["throw-unknown"];

    const result = await newCoordinator(journal, repository).add(
      addWrite(1).input,
    );

    expect(result.ok).toBe(true);
    expect(journal.only().status).toBe("SUCCEEDED");
    expect(repository.append).toHaveBeenCalledTimes(1);
  });

  it("marks an ambiguous append whose contact is absent UNRESOLVED, never FAILED", async () => {
    const journal = new MemoryJournalStore();
    const repository = new ScriptedRepository();
    repository.appendBehaviours = ["ambiguous-not-applied"];

    const result = await newCoordinator(journal, repository).add(
      addWrite(1).input,
    );

    expect(result).toEqual({
      ok: false,
      code: "WRITE_UNRESOLVED",
      operation_id: "00000000-0000-4000-8000-000000000001",
    });
    const entry = journal.only();
    expect(entry.status).toBe("UNRESOLVED");
    expect(entry.resolution).toBeNull();
    expect(entry.observations).toEqual([
      {
        observed_at: expect.any(String),
        contact_found: false,
        observed_record_version: null,
        summary: "No contact with the expected contact ID was found.",
      },
    ]);
    expect(repository.append).toHaveBeenCalledTimes(1);
  });

  it("marks a row with the expected ID but a different payload UNRESOLVED", async () => {
    const journal = new MemoryJournalStore();
    const repository = new ScriptedRepository();
    const write = addWrite(1);
    repository.appendBehaviours = ["ambiguous-not-applied"];
    // While the append is in flight, a row with the expected ID but other
    // values appears (for example an external edit).
    repository.beforeAppend = () => {
      repository.contacts.push({
        ...write.contact,
        notes: "Changed by someone else",
      });
    };

    const result = await newCoordinator(journal, repository).add(write.input);

    expect(result).toMatchObject({ ok: false, code: "WRITE_UNRESOLVED" });
    expect(journal.only()).toMatchObject({
      status: "UNRESOLVED",
      observations: [{ contact_found: true }],
    });
  });

  it("leaves the entry PENDING when the reconciliation read fails, and blocks", async () => {
    const journal = new MemoryJournalStore();
    const repository = new ScriptedRepository();
    repository.appendBehaviours = ["ambiguous-not-applied"];
    // Reads fail from the moment the append is sent.
    repository.beforeAppend = () => {
      repository.failReads = true;
    };
    const coordinator = newCoordinator(journal, repository);

    const result = await coordinator.add(addWrite(1).input);

    expect(result).toMatchObject({ ok: false, code: "WRITE_UNRESOLVED" });
    expect(journal.only()).toMatchObject({
      status: "PENDING",
      attempt_count: 1,
    });

    // The next write reconciles first; still unreadable, so it is rejected
    // without journaling or dispatching anything.
    const next = await coordinator.add(addWrite(2).input);
    expect(next).toEqual({ ok: false, code: "WRITE_UNRESOLVED" });
    expect(journal.entries.size).toBe(1);
    expect(repository.append).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the append landed", true, "SUCCEEDED", true],
    ["the contact is still absent", false, "UNRESOLVED", false],
  ] as const)(
    "after a failed reconciliation read, a later successful read decides it: %s",
    async (_label, landed, status, proceeds) => {
      const journal = new MemoryJournalStore();
      const repository = new ScriptedRepository();
      const write = addWrite(1);
      repository.appendBehaviours = [
        landed ? "ambiguous-applied" : "ambiguous-not-applied",
      ];
      repository.beforeAppend = () => {
        repository.failReads = true;
      };
      const coordinator = newCoordinator(journal, repository);

      await coordinator.add(write.input);
      // A failed read gathered no evidence: still PENDING, no observation.
      expect(journal.only()).toMatchObject({
        status: "PENDING",
        observations: [],
      });

      repository.failReads = false;
      const next = await coordinator.add(addWrite(2).input);

      const entry = journal.entries.get("00000000-0000-4000-8000-000000000001");
      expect(entry?.status).toBe(status);
      expect(entry?.observations).toHaveLength(1);
      expect(next.ok).toBe(proceeds);
      if (!proceeds) {
        expect(next).toEqual({ ok: false, code: "WRITE_UNRESOLVED" });
      }
      // Reconciliation only read: the ambiguous append was never resent.
      expect(
        repository.append.mock.calls.filter(
          ([contact]) => contact.contact_id === write.contact.contact_id,
        ),
      ).toHaveLength(1);
    },
  );

  it("delayed write: a later landing never changes the UNRESOLVED status", async () => {
    const journal = new MemoryJournalStore();
    const repository = new ScriptedRepository();
    const write = addWrite(1);
    repository.appendBehaviours = ["ambiguous-not-applied"];
    const coordinator = newCoordinator(journal, repository);

    await coordinator.add(write.input);
    // The delayed write lands after reconciliation ran.
    repository.contacts.push(structuredClone(write.contact));
    const next = await coordinator.add(addWrite(2).input);

    expect(next).toEqual({ ok: false, code: "WRITE_UNRESOLVED" });
    expect(journal.only().status).toBe("UNRESOLVED");
    expect(repository.append).toHaveBeenCalledTimes(1);
  });
});

describe("ContactWriteCoordinator: interrupted operations and restart", () => {
  it("reconciles an interrupted PENDING add that landed to SUCCEEDED before the new write", async () => {
    const journal = new MemoryJournalStore();
    const repository = new ScriptedRepository();
    const interrupted = addWrite(1);
    await journal.put(await storedEntry(interrupted));
    repository.contacts.push(structuredClone(interrupted.contact));
    const order: string[] = [];
    repository.findById.mockImplementation(async (id) => {
      order.push("reconcile read");
      return repository.contacts.find((c) => c.contact_id === id) ?? null;
    });
    repository.beforeAppend = () => {
      order.push("new dispatch");
    };

    // A fresh coordinator: the object was evicted and reactivated.
    const result = await newCoordinator(journal, repository).add(
      addWrite(2).input,
    );

    expect(result.ok).toBe(true);
    expect(order).toEqual(["reconcile read", "new dispatch"]);
    expect(
      journal.entries.get("20000000-0000-4000-8000-000000000001"),
    ).toMatchObject({
      status: "SUCCEEDED",
    });
  });

  it("reconciles an interrupted PENDING add that was never sent to FAILED without reading", async () => {
    const journal = new MemoryJournalStore();
    const repository = new ScriptedRepository();
    await journal.put(await storedEntry(addWrite(1), { attempt_count: 0 }));

    const result = await newCoordinator(journal, repository).add(
      addWrite(2).input,
    );

    expect(result.ok).toBe(true);
    expect(
      journal.entries.get("20000000-0000-4000-8000-000000000001"),
    ).toMatchObject({
      status: "FAILED",
      attempt_count: 0,
      observations: [],
    });
    expect(repository.findById).not.toHaveBeenCalled();
  });

  it("reconciles an interrupted PENDING add whose contact is absent to UNRESOLVED and rejects the new write", async () => {
    const journal = new MemoryJournalStore();
    const repository = new ScriptedRepository();
    await journal.put(await storedEntry(addWrite(1)));

    const result = await newCoordinator(journal, repository).add(
      addWrite(2).input,
    );

    expect(result).toEqual({ ok: false, code: "WRITE_UNRESOLVED" });
    expect(journal.only()).toMatchObject({ status: "UNRESOLVED" });
    expect(repository.append).not.toHaveBeenCalled();
  });

  it("reconciles an interrupted enhance by its expected post-write record version", async () => {
    const { generateRecordVersion } = await import("../../src/domain/contacts");
    const journal = new MemoryJournalStore();
    const repository = new ScriptedRepository();
    const target = addWrite(1).contact;
    const enhanced = {
      ...target,
      company: "New Co",
      updated_at: "2026-12-20T09:00:01.000Z",
    };
    repository.contacts.push(enhanced);
    const enhanceEntry = (id: string, expected: string): JournalEntry =>
      journalEntrySchema.parse({
        operation_id: id,
        operation_type: "enhance",
        status: "PENDING",
        contact_id: target.contact_id,
        payload_hash: "a".repeat(64),
        expected_record_version: expected,
        created_at: "2026-12-20T09:00:00.000Z",
        updated_at: "2026-12-20T09:00:00.000Z",
        attempt_count: 1,
        observations: [],
        resolution: null,
      });
    await journal.put(
      enhanceEntry(
        "20000000-0000-4000-8000-000000000001",
        await generateRecordVersion(enhanced),
      ),
    );
    await journal.put(
      enhanceEntry(
        "20000000-0000-4000-8000-000000000002",
        await generateRecordVersion(target),
      ),
    );

    const result = await newCoordinator(journal, repository).add(
      addWrite(2).input,
    );

    expect(result).toEqual({ ok: false, code: "WRITE_UNRESOLVED" });
    expect(
      journal.entries.get("20000000-0000-4000-8000-000000000001")?.status,
    ).toBe("SUCCEEDED");
    expect(
      journal.entries.get("20000000-0000-4000-8000-000000000002")?.status,
    ).toBe("UNRESOLVED");
  });

  it("keeps blocking across restarts, whatever contact is targeted", async () => {
    const journal = new MemoryJournalStore();
    const repository = new ScriptedRepository();
    repository.appendBehaviours = ["ambiguous-not-applied"];
    const write = addWrite(1);
    await newCoordinator(journal, repository).add(write.input);
    const unresolved = journal.only();
    expect(unresolved.status).toBe("UNRESOLVED");

    // Evidence of success appears, many restarts and a long time later.
    repository.contacts.push(structuredClone(write.contact));
    const farFuture = steppingClock("2027-12-23T10:00:00.000Z");
    for (const request of [write, addWrite(2), addWrite(3)]) {
      const restarted = newCoordinator(journal, repository, { now: farFuture });
      await expect(restarted.add(request.input)).resolves.toEqual({
        ok: false,
        code: "WRITE_UNRESOLVED",
      });
    }

    // Never changed, expired or pruned.
    expect(journal.only()).toEqual(unresolved);
    expect(repository.append).toHaveBeenCalledTimes(1);
  });

  it("blocks on an unreadable journal entry instead of skipping it", async () => {
    const repository = new ScriptedRepository();
    const journal = new MemoryJournalStore();
    journal.list = async () => {
      const { JournalStoreError } = await import(
        "../../src/application/writes/journal-store"
      );
      throw new JournalStoreError();
    };

    const result = await newCoordinator(journal, repository).add(
      addWrite(1).input,
    );

    expect(result).toEqual({ ok: false, code: "INTERNAL_ERROR" });
    expect(repository.append).not.toHaveBeenCalled();
  });
});

describe("ContactWriteCoordinator: retention (owner-approved policy)", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const NOW = "2026-12-23T10:00:00.000Z";
  const OLD = "2026-11-01T00:00:00.000Z";
  const RECENT = "2026-12-22T00:00:00.000Z";
  const resolution = {
    operator_id: "operator@example.com",
    resolved_at: OLD,
    previous_status: "UNRESOLVED",
    new_status: "SUCCEEDED",
    decision: "applied",
    reason: "Row present with matching values.",
    responsibility_accepted: true,
  } as const;

  function entry(
    n: number,
    overrides: Partial<JournalEntry>,
  ): Promise<JournalEntry> {
    return storedEntry(addWrite(9), {
      operation_id: `30000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`,
      created_at: OLD,
      updated_at: OLD,
      ...overrides,
    });
  }

  it("selects only automatic SUCCEEDED and FAILED entries 30 days old or more", async () => {
    const nowMs = Date.parse(NOW);
    const exactly30 = new Date(nowMs - 30 * DAY).toISOString();
    const justUnder30 = new Date(nowMs - 30 * DAY + 1).toISOString();
    const entries = await Promise.all([
      entry(1, { status: "SUCCEEDED" }),
      entry(2, { status: "FAILED" }),
      entry(3, {
        status: "SUCCEEDED",
        created_at: exactly30,
        updated_at: exactly30,
      }),
      entry(4, {
        status: "SUCCEEDED",
        created_at: justUnder30,
        updated_at: justUnder30,
      }),
      entry(5, { status: "SUCCEEDED", created_at: RECENT, updated_at: RECENT }),
      entry(6, { status: "UNRESOLVED" }),
      entry(7, { status: "PENDING" }),
      entry(8, { status: "SUCCEEDED", resolution }),
      entry(9, {
        status: "FAILED",
        resolution: { ...resolution, new_status: "FAILED" },
      }),
    ]);

    expect(selectPrunableEntries(entries, nowMs)).toEqual([
      "30000000-0000-4000-8000-000000000001",
      "30000000-0000-4000-8000-000000000002",
      "30000000-0000-4000-8000-000000000003",
    ]);
    expect(JOURNAL_RETENTION_MS).toBe(30 * DAY);
  });

  it("selects at most the batch limit, oldest first", async () => {
    const entries = await Promise.all(
      [3, 1, 2].map((n) =>
        entry(n, {
          status: "SUCCEEDED",
          created_at: `2026-10-0${n}T00:00:00.000Z`,
          updated_at: `2026-10-0${n}T00:00:00.000Z`,
        }),
      ),
    );

    expect(
      selectPrunableEntries(entries, Date.parse(NOW), JOURNAL_RETENTION_MS, 2),
    ).toEqual([
      "30000000-0000-4000-8000-000000000001",
      "30000000-0000-4000-8000-000000000002",
    ]);
    expect(JOURNAL_PRUNE_BATCH_LIMIT).toBe(128);
  });

  it("prunes eligible entries in one delete during a write, keeping all others", async () => {
    const journal = new MemoryJournalStore();
    const repository = new ScriptedRepository();
    const kept = await Promise.all([
      entry(5, { status: "SUCCEEDED", created_at: RECENT, updated_at: RECENT }),
      entry(8, { status: "SUCCEEDED", resolution }),
    ]);
    for (const e of [
      await entry(1, { status: "SUCCEEDED" }),
      await entry(2, { status: "FAILED" }),
      ...kept,
    ]) {
      await journal.put(e);
    }
    const order: string[] = [];
    const originalDelete = journal.delete.bind(journal);
    journal.delete = async (ids) => {
      order.push("prune");
      await originalDelete(ids);
    };
    repository.beforeAppend = () => {
      order.push("dispatch");
    };

    const result = await newCoordinator(journal, repository, {
      now: steppingClock(NOW),
    }).add(addWrite(1).input);

    expect(result.ok).toBe(true);
    expect(order).toEqual(["prune", "dispatch"]);
    expect(journal.deletes).toEqual([
      [
        "30000000-0000-4000-8000-000000000001",
        "30000000-0000-4000-8000-000000000002",
      ],
    ]);
    for (const e of kept) {
      expect(journal.entries.get(e.operation_id)).toEqual(e);
    }
    expect(journal.entries.has("00000000-0000-4000-8000-000000000001")).toBe(
      true,
    );
  });

  it("prunes nothing when an UNRESOLVED entry blocks the write", async () => {
    const journal = new MemoryJournalStore();
    const repository = new ScriptedRepository();
    await journal.put(await entry(1, { status: "SUCCEEDED" }));
    await journal.put(await entry(6, { status: "UNRESOLVED" }));

    const result = await newCoordinator(journal, repository, {
      now: steppingClock(NOW),
    }).add(addWrite(1).input);

    expect(result).toEqual({ ok: false, code: "WRITE_UNRESOLVED" });
    expect(journal.deletes).toEqual([]);
    expect(journal.entries.size).toBe(2);
  });

  it("prunes nothing when a PENDING entry cannot be reconciled", async () => {
    const journal = new MemoryJournalStore();
    const repository = new ScriptedRepository();
    repository.failReads = true;
    await journal.put(await entry(1, { status: "SUCCEEDED" }));
    await journal.put(
      await entry(7, {
        status: "PENDING",
        created_at: RECENT,
        updated_at: RECENT,
      }),
    );

    const result = await newCoordinator(journal, repository, {
      now: steppingClock(NOW),
    }).add(addWrite(1).input);

    expect(result).toEqual({ ok: false, code: "WRITE_UNRESOLVED" });
    expect(journal.deletes).toEqual([]);
    expect(journal.entries.size).toBe(2);
  });

  it("never prunes an old entry it has just reconciled", async () => {
    const journal = new MemoryJournalStore();
    const repository = new ScriptedRepository();
    const interrupted = addWrite(1);
    await journal.put(
      await storedEntry(interrupted, { created_at: OLD, updated_at: OLD }),
    );
    repository.contacts.push(structuredClone(interrupted.contact));

    const result = await newCoordinator(journal, repository, {
      now: steppingClock(NOW),
    }).add(addWrite(2).input);

    expect(result.ok).toBe(true);
    expect(journal.deletes).toEqual([]);
    expect(
      journal.entries.get("20000000-0000-4000-8000-000000000001")?.status,
    ).toBe("SUCCEEDED");
  });
});

describe("ContactWriteCoordinator: failure injection", () => {
  it.each(INTERRUPTION_CASES)(
    "recovers an add interrupted $name before any new write",
    (testCase) => {
      const store = new MemoryJournalStore();
      return runInterruptionCase(testCase, {
        withStore: (fn) => fn(store),
        restart: async () => undefined,
      });
    },
  );
});

describe("ContactWriteCoordinator: journal content", () => {
  it("stores identifiers and hashes only, never contact field values", async () => {
    const journal = new MemoryJournalStore();
    const repository = new ScriptedRepository();
    repository.appendBehaviours = [
      "ambiguous-applied",
      "ambiguous-not-applied",
    ];
    const coordinator = newCoordinator(journal, repository);
    const writes = [addWrite(1), addWrite(2)];

    for (const write of writes) {
      await coordinator.add(write.input);
    }

    const serialized = JSON.stringify(journal.puts);
    for (const { contact } of writes) {
      for (const value of [
        contact.name,
        contact.email,
        contact.phone,
        contact.company,
        contact.notes,
      ]) {
        expect(serialized).not.toContain(value);
      }
    }
    for (const put of journal.puts) {
      expect(journalEntrySchema.safeParse(put).success).toBe(true);
      expect(Object.keys(put).sort()).toEqual([
        "attempt_count",
        "contact_id",
        "created_at",
        "idempotency_key",
        "observations",
        "operation_id",
        "operation_type",
        "payload_hash",
        "resolution",
        "status",
        "updated_at",
      ]);
    }
  });
});
