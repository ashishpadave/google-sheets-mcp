/**
 * Failure injection for the write coordinator (issue #34, review
 * remediation clarification).
 *
 * Each case lets a real coordinator run an add until a chosen point and
 * then "kills" it there: the step it is waiting on never settles, so it
 * takes no further action, exactly as if the object had been evicted or
 * the process had stopped. A new coordinator over the same journal then
 * plays the reactivated object. The harness checks that recovery happens
 * before any new write is dispatched, that the interrupted append is never
 * sent again, and that insufficient evidence leaves writes blocked across
 * a further reactivation.
 *
 * The same cases run against the in-memory journal and against real
 * Durable Object storage with `evictDurableObject` between the phases.
 */
import { expect } from "vitest";
import type { JournalStore } from "../../src/application/writes/journal-store";
import type {
  AddContactWrite,
  WriteResult,
} from "../../src/application/writes/write-coordinator";
import { deriveContactId } from "../../src/domain/contacts";
import type { JournalEntry, JournalStatus } from "../../src/domain/journal";
import {
  type AppendBehaviour,
  deferred,
  interruptingJournalStore,
  newCoordinator,
  ScriptedRepository,
  sequentialIds,
} from "./coordinator";
import { testContact } from "./sheets";

export interface InterruptionCase {
  readonly name: string;
  /** Kill the coordinator right after this durable journal write. */
  readonly interruptAfterPut?: (entry: JournalEntry) => boolean;
  /** Or kill it inside the Sheets append. */
  readonly appendBehaviour?: AppendBehaviour;
  /** `attempt_count` of the PENDING entry the dead coordinator leaves. */
  readonly leftAttemptCount: number;
  /** Status reconciliation gives the interrupted entry. */
  readonly recoveredStatus: JournalStatus;
  /** Whether new writes may proceed after recovery. */
  readonly writesProceed: boolean;
  /** How often the interrupted contact's append was sent, in total. */
  readonly interruptedAppends: number;
  /** What the reactivated coordinators did, in order. */
  readonly events: readonly string[];
}

export const INTERRUPTION_CASES: readonly InterruptionCase[] = [
  {
    name: "after PENDING is durable, before the dispatch boundary",
    interruptAfterPut: (e) => e.status === "PENDING" && e.attempt_count === 0,
    leftAttemptCount: 0,
    recoveredStatus: "FAILED",
    writesProceed: true,
    interruptedAppends: 0,
    // Never sent is durable evidence: no read is needed.
    events: ["dispatch next", "dispatch later"],
  },
  {
    name: "at the dispatch boundary, before the request is sent",
    interruptAfterPut: (e) => e.status === "PENDING" && e.attempt_count === 1,
    leftAttemptCount: 1,
    recoveredStatus: "UNRESOLVED",
    writesProceed: false,
    interruptedAppends: 0,
    // The coordinator cannot tell the request was not sent: absence is not
    // evidence of failure, so writes stay blocked.
    events: ["recovery read"],
  },
  {
    name: "after dispatch, when the append landed",
    appendBehaviour: "interrupt-applied",
    leftAttemptCount: 1,
    recoveredStatus: "SUCCEEDED",
    writesProceed: true,
    interruptedAppends: 1,
    events: ["recovery read", "dispatch next", "dispatch later"],
  },
  {
    name: "after dispatch, when the append did not land",
    appendBehaviour: "interrupt-not-applied",
    leftAttemptCount: 1,
    recoveredStatus: "UNRESOLVED",
    writesProceed: false,
    interruptedAppends: 1,
    events: ["recovery read"],
  },
];

/** Where the journal lives and how the object restarts. */
export interface InterruptionHost {
  /** Runs `fn` with the journal, inside the object when there is one. */
  withStore<T>(fn: (store: JournalStore) => Promise<T>): Promise<T>;
  /** Evicts or restarts the object between phases. */
  restart(): Promise<void>;
}

function addWrite(n: number): AddContactWrite {
  const key = `60000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
  return {
    idempotency_key: key,
    contact: testContact(n, {
      contact_id: deriveContactId(key),
      name: `Interrupted Person ${n}`,
      email: `interrupted${n}@example.com`,
    }),
  };
}

export async function runInterruptionCase(
  testCase: InterruptionCase,
  host: InterruptionHost,
): Promise<void> {
  const repository = new ScriptedRepository();
  const interrupted = addWrite(1);
  const next = addWrite(2);
  const later = addWrite(3);
  const reached = deferred();
  repository.onInterrupt = reached.resolve;
  if (testCase.appendBehaviour !== undefined) {
    repository.appendBehaviours = [testCase.appendBehaviour];
  }

  // Phase 1: run the add until the injected failure; that coordinator is dead.
  await host.withStore(async (store) => {
    const journal =
      testCase.interruptAfterPut === undefined
        ? store
        : interruptingJournalStore(
            store,
            testCase.interruptAfterPut,
            reached.resolve,
          );
    void newCoordinator(journal, repository, {
      newOperationId: sequentialIds("a0000000"),
    }).add(interrupted);
    await reached.promise;
  });

  await host.restart();

  const events: string[] = [];
  repository.findById.mockImplementation(async (contactId) => {
    events.push("recovery read");
    const found = repository.contacts.find((c) => c.contact_id === contactId);
    return found === undefined ? null : structuredClone(found);
  });
  repository.beforeAppend = (contact) => {
    events.push(
      contact.contact_id === next.contact.contact_id
        ? "dispatch next"
        : contact.contact_id === later.contact.contact_id
          ? "dispatch later"
          : "dispatch interrupted",
    );
  };

  // Phase 2: the reactivated coordinator's first write.
  const phase2 = await host.withStore(async (store) => {
    const left = await store.list();
    const result = await newCoordinator(store, repository, {
      newOperationId: sequentialIds("b0000000"),
    }).add(next);
    return { left, result, after: await store.list() };
  });

  await host.restart();

  // Phase 3: a further reactivation.
  const phase3 = await host.withStore(async (store) => {
    const result = await newCoordinator(store, repository, {
      newOperationId: sequentialIds("c0000000"),
    }).add(later);
    return { result, after: await store.list() };
  });

  const entryOf = (entries: JournalEntry[]) =>
    entries.find((e) => e.contact_id === interrupted.contact.contact_id);

  expect(phase2.left).toEqual([
    expect.objectContaining({
      status: "PENDING",
      attempt_count: testCase.leftAttemptCount,
      contact_id: interrupted.contact.contact_id,
    }),
  ]);
  expect(events).toEqual(testCase.events);
  expect(entryOf(phase2.after)?.status).toBe(testCase.recoveredStatus);
  expect(entryOf(phase3.after)).toEqual(entryOf(phase2.after));
  expect(
    repository.append.mock.calls.filter(
      ([contact]) => contact.contact_id === interrupted.contact.contact_id,
    ),
  ).toHaveLength(testCase.interruptedAppends);

  const expected: (result: WriteResult) => void = testCase.writesProceed
    ? (result) => expect(result.ok).toBe(true)
    : (result) =>
        expect(result).toEqual({ ok: false, code: "WRITE_UNRESOLVED" });
  expected(phase2.result);
  expected(phase3.result);
  if (!testCase.writesProceed) {
    // Nothing new was journaled while blocked.
    expect(phase3.after).toHaveLength(1);
  }
}
