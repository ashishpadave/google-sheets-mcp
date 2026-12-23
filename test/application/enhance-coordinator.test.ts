/**
 * The enhancement workflow of the write coordinator (issue #43), with an
 * in-memory journal and a scripted repository. The same workflow over real
 * Durable Object storage and the Sheets adapter is covered by
 * `test/reliability/enhance-contact-reliability.test.ts`.
 */
import { describe, expect, it } from "vitest";
import { ContactRepositoryError } from "../../src/application/contacts/contact-repository";
import {
  type Contact,
  type EnhanceContactInput,
  generateRecordVersion,
} from "../../src/domain/contacts";
import {
  hashAddPayload,
  type JournalEntry,
  journalEntrySchema,
} from "../../src/domain/journal";
import {
  deferred,
  interruptingJournalStore,
  MemoryJournalStore,
  newCoordinator,
  ScriptedRepository,
  steppingClock,
  testAdd,
} from "../helpers/coordinator";
import { testContact } from "../helpers/sheets";

const OPERATION_1 = "00000000-0000-4000-8000-000000000001";

/** Blank phone and notes; populated name, email and company. */
const TARGET = testContact(1, { phone: "", notes: "" });
const OTHER = testContact(2);

function rig(contacts: Contact[] = [TARGET, OTHER]) {
  const journal = new MemoryJournalStore();
  const repository = new ScriptedRepository();
  repository.contacts.push(...structuredClone(contacts));
  return {
    journal,
    repository,
    coordinator: newCoordinator(journal, repository),
    /** Nothing was written or journaled. */
    expectUntouched: () => {
      expect(repository.contacts).toEqual(contacts);
      expect(repository.update).not.toHaveBeenCalled();
      expect(repository.append).not.toHaveBeenCalled();
      expect(journal.puts).toEqual([]);
    },
  };
}

/** A request previewed against `contact` as it is now. */
async function request(
  contact: Contact,
  changes: Pick<EnhanceContactInput, "fill_fields" | "replace_fields">,
): Promise<EnhanceContactInput> {
  return {
    contact_id: contact.contact_id,
    expected_record_version: await generateRecordVersion(contact),
    confirm: true,
    ...changes,
  };
}

const fillNotes = () =>
  request(TARGET, { fill_fields: { notes: "Synthetic new note" } });

const newAdd = testAdd("43000000-0000-4000-8000-000000000001", {
  name: "New Person",
  email: "new.person@example.com",
});

describe("enhance: definite outcomes", () => {
  it("fills and replaces the selected fields only, journaling PENDING before dispatch", async () => {
    const { journal, repository, coordinator } = rig();
    const atDispatch: JournalEntry[][] = [];
    repository.beforeUpdate = async () => {
      atDispatch.push(await journal.list());
    };

    const result = await coordinator.enhance(
      await request(TARGET, {
        fill_fields: { notes: "Synthetic new note" },
        replace_fields: { company: "New Company Ltd" },
      }),
    );

    // The stepping clock: the retention check reads 10:00:00.
    const enhanced: Contact = {
      ...TARGET,
      company: "New Company Ltd",
      notes: "Synthetic new note",
      updated_at: "2026-12-23T10:00:01.000Z",
    };
    expect(result).toEqual({
      ok: true,
      outcome: "ENHANCED",
      operation_id: OPERATION_1,
      contact: enhanced,
      changed_fields: ["company", "notes"],
    });
    expect(repository.contacts).toEqual([enhanced, OTHER]);
    expect(repository.update).toHaveBeenCalledTimes(1);
    expect(repository.update).toHaveBeenCalledWith(TARGET.contact_id, enhanced);

    expect(atDispatch).toEqual([
      [expect.objectContaining({ status: "PENDING", attempt_count: 1 })],
    ]);
    expect(journal.puts.map((p) => [p.status, p.attempt_count])).toEqual([
      ["PENDING", 0],
      ["PENDING", 1],
      ["SUCCEEDED", 1],
    ]);
    expect(journal.only()).toEqual({
      operation_id: OPERATION_1,
      operation_type: "enhance",
      status: "SUCCEEDED",
      contact_id: TARGET.contact_id,
      payload_hash: await hashAddPayload(enhanced),
      expected_record_version: await generateRecordVersion(enhanced),
      created_at: "2026-12-23T10:00:01.000Z",
      updated_at: expect.any(String),
      attempt_count: 1,
      observations: [],
      resolution: null,
    });
  });

  it("marks a definite rejection FAILED, and does not block later writes", async () => {
    const { journal, repository, coordinator } = rig();
    repository.updateBehaviours = ["reject"];

    const result = await coordinator.enhance(await fillNotes());

    expect(result).toEqual({
      ok: false,
      code: "CONFIGURATION_ERROR",
      operation_id: OPERATION_1,
    });
    expect(journal.only()).toMatchObject({
      status: "FAILED",
      attempt_count: 1,
    });
    expect(repository.contacts).toEqual([TARGET, OTHER]);
    expect(repository.findById).not.toHaveBeenCalled();
    expect((await coordinator.enhance(await fillNotes())).ok).toBe(true);
  });

  it("marks FAILED when the repository no longer finds the target", async () => {
    const { journal, repository, coordinator } = rig();
    repository.beforeUpdate = () => {
      throw new ContactRepositoryError("CONTACT_NOT_FOUND");
    };

    expect(await coordinator.enhance(await fillNotes())).toEqual({
      ok: false,
      code: "CONTACT_NOT_FOUND",
      operation_id: OPERATION_1,
    });
    expect(journal.only().status).toBe("FAILED");
  });

  it("never dispatches when the PENDING entry could not be stored", async () => {
    const { journal, repository, coordinator } = rig();
    journal.failNextPut = true;

    expect(await coordinator.enhance(await fillNotes())).toEqual({
      ok: false,
      code: "INTERNAL_ERROR",
    });
    expect(repository.update).not.toHaveBeenCalled();
  });
});

describe("enhance: rejected without writing or journaling", () => {
  it("returns CONTACT_NOT_FOUND for a missing target", async () => {
    const { coordinator, expectUntouched } = rig();
    const absent = testContact(9);

    expect(
      await coordinator.enhance(
        await request(absent, { fill_fields: { notes: "x" } }),
      ),
    ).toEqual({ ok: false, code: "CONTACT_NOT_FOUND" });
    expectUntouched();
  });

  it("returns STALE_CONTACT when the contact changed but updated_at did not", async () => {
    const edited = { ...TARGET, company: "Edited By Hand" };
    const { coordinator, expectUntouched } = rig([edited, OTHER]);

    expect(await coordinator.enhance(await fillNotes())).toEqual({
      ok: false,
      code: "STALE_CONTACT",
    });
    expectUntouched();
  });

  it("reports staleness before judging the plan", async () => {
    const edited = { ...TARGET, notes: "Filled by hand" };
    const { coordinator, expectUntouched } = rig([edited, OTHER]);

    expect(await coordinator.enhance(await fillNotes())).toEqual({
      ok: false,
      code: "STALE_CONTACT",
    });
    expectUntouched();
  });

  it.each([
    [
      "a populated fill target",
      { fill_fields: { company: "Other Ltd", notes: "New" } },
      { ok: false, code: "FILL_TARGET_POPULATED", fields: ["company"] },
    ],
    [
      "a blank replacement target",
      { replace_fields: { company: "Other Ltd", phone: "+44 20 7946 0000" } },
      { ok: false, code: "REPLACE_TARGET_BLANK", fields: ["phone"] },
    ],
    [
      "no effective changes",
      { replace_fields: { company: TARGET.company } },
      { ok: false, code: "NO_EFFECTIVE_CHANGES" },
    ],
  ])("rejects %s", async (_label, changes, expected) => {
    const { coordinator, expectUntouched } = rig();

    expect(await coordinator.enhance(await request(TARGET, changes))).toEqual(
      expected,
    );
    expectUntouched();
  });

  it.each([
    ["a non-object", () => "not a request"],
    [
      "confirm: false",
      async () => ({ ...(await fillNotes()), confirm: false }),
    ],
    [
      "a server-managed field",
      async () => ({
        ...(await fillNotes()),
        fill_fields: { updated_at: "2026-12-23T10:00:00.000Z" },
      }),
    ],
    [
      "an unknown key",
      async () => ({ ...(await fillNotes()), sheet: "Other" }),
    ],
  ])("rejects %s before reading anything", async (_label, build) => {
    const { repository, coordinator, expectUntouched } = rig();

    expect(
      await coordinator.enhance((await build()) as EnhanceContactInput),
    ).toEqual({ ok: false, code: "VALIDATION_ERROR" });
    expect(repository.findAll).not.toHaveBeenCalled();
    expectUntouched();
  });

  it("returns the safe code when the check read fails", async () => {
    const { repository, coordinator, expectUntouched } = rig();
    repository.failReads = true;

    expect(await coordinator.enhance(await fillNotes())).toEqual({
      ok: false,
      code: "UPSTREAM_UNAVAILABLE",
    });
    expectUntouched();
  });
});

describe("enhance: duplicate email", () => {
  it("rejects a replacement email held by other contacts, listing each", async () => {
    const alsoOther = testContact(3, { email: OTHER.email });
    const { coordinator, expectUntouched } = rig([OTHER, TARGET, alsoOther]);

    const result = await coordinator.enhance(
      await request(TARGET, {
        fill_fields: { notes: "New" },
        replace_fields: { email: ` ${OTHER.email.toUpperCase()} ` },
      }),
    );

    expect(result).toEqual({
      ok: false,
      code: "DUPLICATE_CONTACT",
      candidates: [
        expect.objectContaining({
          contact: OTHER,
          record_version: await generateRecordVersion(OTHER),
          fields: expect.objectContaining({
            email: {
              status: "equal",
              existing: OTHER.email,
              proposed: OTHER.email,
            },
            notes: { status: "missing", existing: "", proposed: "New" },
          }),
        }),
        expect.objectContaining({ contact: alsoOther }),
      ],
    });
    expectUntouched();
  });

  it("matches a stored email whose letter case differs", async () => {
    const mixed = { ...OTHER, email: "Person2@Example.com" };
    const { coordinator, expectUntouched } = rig([TARGET, mixed]);

    expect(
      await coordinator.enhance(
        await request(TARGET, {
          replace_fields: { email: "person2@example.com" },
        }),
      ),
    ).toMatchObject({ ok: false, code: "DUPLICATE_CONTACT" });
    expectUntouched();
  });

  it("rejects filling a blank email with one held by another contact", async () => {
    const noEmail = { ...TARGET, email: "", phone: "+44 20 7946 0000" };
    const { coordinator, expectUntouched } = rig([noEmail, OTHER]);

    expect(
      await coordinator.enhance(
        await request(noEmail, { fill_fields: { email: OTHER.email } }),
      ),
    ).toMatchObject({ ok: false, code: "DUPLICATE_CONTACT" });
    expectUntouched();
  });

  it("allows an email no other contact has", async () => {
    const { coordinator } = rig();

    expect(
      await coordinator.enhance(
        await request(TARGET, {
          replace_fields: { email: "unused@example.com" },
        }),
      ),
    ).toMatchObject({ ok: true, changed_fields: ["email"] });
  });

  it("does not check an email the enhancement leaves unchanged", async () => {
    const shared = { ...OTHER, email: TARGET.email };
    const { coordinator } = rig([TARGET, shared]);

    // The target's own email, requested again, is not a change either.
    expect(
      await coordinator.enhance(
        await request(TARGET, {
          fill_fields: { notes: "New" },
          replace_fields: { email: TARGET.email },
        }),
      ),
    ).toMatchObject({ ok: true, changed_fields: ["notes"] });
  });
});

describe("enhance: serialization", () => {
  it("runs concurrent enhancements and adds one at a time; a second one from the same preview is stale", async () => {
    const { journal, repository, coordinator } = rig();
    const events: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const slowly = (name: string) => async () => {
      events.push(name);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
    };
    repository.beforeUpdate = slowly("update");
    repository.beforeAppend = slowly("append");

    const results = await Promise.all([
      coordinator.enhance(await fillNotes()),
      coordinator.enhance(
        await request(TARGET, { replace_fields: { company: "Lost Update" } }),
      ),
      coordinator.add(newAdd.input),
      // The email the add before it has just taken.
      coordinator.enhance(
        await request(OTHER, {
          replace_fields: { email: newAdd.input.email },
        }),
      ),
    ]);

    expect(results.map((r) => (r.ok ? r.outcome : r.code))).toEqual([
      "ENHANCED",
      "STALE_CONTACT",
      "CREATED",
      "DUPLICATE_CONTACT",
    ]);
    expect(events).toEqual(["update", "append"]);
    expect(maxInFlight).toBe(1);
    expect(repository.contacts[0]).toMatchObject({
      company: TARGET.company,
      notes: "Synthetic new note",
    });
    expect(journal.entries.size).toBe(2);
  });
});

describe("enhance: ambiguous outcomes", () => {
  it.each(["ambiguous-applied", "throw-unknown"] as const)(
    "reconciles an update that landed (%s) to SUCCEEDED without retrying",
    async (behaviour) => {
      const { journal, repository, coordinator } = rig();
      repository.updateBehaviours = [behaviour];

      const result = await coordinator.enhance(await fillNotes());

      expect(result).toMatchObject({
        ok: true,
        outcome: "ENHANCED",
        changed_fields: ["notes"],
      });
      expect(repository.update).toHaveBeenCalledTimes(1);
      expect(repository.findById).toHaveBeenCalledWith(TARGET.contact_id);
      const entry = journal.only() as JournalEntry & {
        expected_record_version: string;
      };
      expect(entry.status).toBe("SUCCEEDED");
      expect(entry.observations).toMatchObject([
        {
          contact_found: true,
          observed_record_version: entry.expected_record_version,
        },
      ]);
    },
  );

  it.each([
    ["still shows its pre-write values", () => undefined, true],
    [
      "is missing",
      (repository: ScriptedRepository) => {
        repository.contacts.shift();
      },
      false,
    ],
    [
      "shows the intended change alongside another one",
      (repository: ScriptedRepository, written: Contact) => {
        repository.contacts[0] = { ...written, company: "Edited By Hand" };
      },
      true,
    ],
  ] as const)(
    "becomes UNRESOLVED, never FAILED, when the target %s; all writes are then blocked",
    async (_label, disturb, contact_found) => {
      const { journal, repository, coordinator } = rig();
      repository.updateBehaviours = ["ambiguous-not-applied"];
      repository.beforeUpdate = (written) => disturb(repository, written);

      expect(await coordinator.enhance(await fillNotes())).toEqual({
        ok: false,
        code: "WRITE_UNRESOLVED",
        operation_id: OPERATION_1,
      });
      const unresolved = journal.only();
      expect(unresolved).toMatchObject({
        status: "UNRESOLVED",
        attempt_count: 1,
        resolution: null,
        observations: [{ contact_found }],
      });

      // The delayed write lands. Even so, a year later and after restarts,
      // nothing clears the block, for adds or for any enhancement target.
      const written = repository.update.mock.calls[0]?.[1] as Contact;
      repository.contacts[0] = structuredClone(written);
      const now = steppingClock("2027-12-23T10:00:00.000Z");
      const blocked = { ok: false, code: "WRITE_UNRESOLVED" };
      const restarted = () => newCoordinator(journal, repository, { now });
      expect(await restarted().add(newAdd.input)).toEqual(blocked);
      expect(
        await restarted().enhance(
          await request(OTHER, { fill_fields: { notes: "x" } }),
        ),
      ).toEqual(blocked);
      expect(await restarted().enhance(await fillNotes())).toEqual(blocked);
      expect(journal.only()).toEqual(unresolved);
      expect(repository.update).toHaveBeenCalledTimes(1);
      expect(repository.append).not.toHaveBeenCalled();
    },
  );

  it("stays PENDING when the reconciliation read fails, and is decided by a later read", async () => {
    const { journal, repository, coordinator } = rig();
    repository.updateBehaviours = ["ambiguous-applied"];
    repository.beforeUpdate = () => {
      repository.failReads = true;
    };

    const blocked = { ok: false, code: "WRITE_UNRESOLVED" };
    expect(await coordinator.enhance(await fillNotes())).toMatchObject(blocked);
    expect(journal.only()).toMatchObject({
      status: "PENDING",
      observations: [],
    });
    expect(await coordinator.add(newAdd.input)).toEqual(blocked);

    repository.failReads = false;
    expect((await coordinator.add(newAdd.input)).ok).toBe(true);
    expect(journal.entries.get(OPERATION_1)?.status).toBe("SUCCEEDED");
    expect(repository.update).toHaveBeenCalledTimes(1);
  });

  it("is blocked by an UNRESOLVED add", async () => {
    const { repository, coordinator } = rig();
    repository.appendBehaviours = ["ambiguous-not-applied"];
    await coordinator.add(newAdd.input);

    expect(await coordinator.enhance(await fillNotes())).toEqual({
      ok: false,
      code: "WRITE_UNRESOLVED",
    });
    expect(repository.update).not.toHaveBeenCalled();
  });
});

describe("enhance: interruption", () => {
  it.each([
    ["before the dispatch boundary", 0, undefined, 0, "FAILED"],
    ["at the dispatch boundary, before sending", 1, undefined, 0, "UNRESOLVED"],
    ["after an update that landed", null, "interrupt-applied", 1, "SUCCEEDED"],
    [
      "after an update that did not land",
      null,
      "interrupt-not-applied",
      1,
      "UNRESOLVED",
    ],
  ] as const)(
    "%s: the next coordinator reconciles first and never resends",
    async (_label, diesAfterAttempt, behaviour, updates, recovered) => {
      const { journal, repository } = rig();
      const reached = deferred();
      repository.onInterrupt = reached.resolve;
      if (behaviour !== undefined) {
        repository.updateBehaviours = [behaviour];
      }
      const dying = interruptingJournalStore(
        journal,
        (e) => e.status === "PENDING" && e.attempt_count === diesAfterAttempt,
        reached.resolve,
      );
      void newCoordinator(dying, repository).enhance(await fillNotes());
      await reached.promise;
      expect(journal.only().status).toBe("PENDING");

      const next = await newCoordinator(journal, repository, {
        newOperationId: () => "b0000000-0000-4000-8000-000000000001",
      }).add(newAdd.input);

      expect(journal.entries.get(OPERATION_1)?.status).toBe(recovered);
      expect(repository.update).toHaveBeenCalledTimes(updates);
      if (recovered === "UNRESOLVED") {
        expect(next).toEqual({ ok: false, code: "WRITE_UNRESOLVED" });
        expect(repository.append).not.toHaveBeenCalled();
      } else {
        expect(next.ok).toBe(true);
      }
    },
  );
});

describe("enhance: journal content", () => {
  it("stores identifiers and hashes only, never contact field values", async () => {
    const { journal, repository, coordinator } = rig();
    repository.updateBehaviours = [
      "ambiguous-applied",
      "ambiguous-not-applied",
    ];
    const values = {
      phone: "+44 20 7946 0123",
      notes: "Synthetic private note",
    };
    const first = await coordinator.enhance(
      await request(TARGET, { fill_fields: values }),
    );
    await coordinator.enhance(
      await request(OTHER, { fill_fields: { notes: values.notes } }),
    );

    expect(first.ok).toBe(true);
    expect(journal.puts.map((p) => p.status)).toContain("UNRESOLVED");
    const serialized = JSON.stringify(journal.puts);
    for (const value of [
      ...Object.values(values),
      TARGET.name,
      TARGET.email,
      TARGET.company,
      OTHER.name,
      OTHER.email,
    ]) {
      expect(serialized).not.toContain(value);
    }
    for (const put of journal.puts) {
      expect(journalEntrySchema.safeParse(put).success).toBe(true);
    }
  });
});
