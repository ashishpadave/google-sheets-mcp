/**
 * Test doubles for the write coordinator: an in-memory journal store that
 * outlives coordinator instances (to simulate a restart), and a contact
 * repository whose write and read behaviour each test scripts.
 */
import { vi } from "vitest";
import {
  type ContactRepository,
  ContactRepositoryError,
} from "../../src/application/contacts/contact-repository";
import type { JournalStore } from "../../src/application/writes/journal-store";
import { buildNewContact } from "../../src/application/contacts/add-contact";
import { ContactWriteCoordinator } from "../../src/application/writes/write-coordinator";
import type {
  AddContactInput,
  Contact,
  ContactFields,
} from "../../src/domain/contacts";
import type { JournalEntry } from "../../src/domain/journal";

/**
 * A durable-looking journal held in a Map. Entries are cloned in and out,
 * so a coordinator cannot keep a live reference to stored state.
 */
export class MemoryJournalStore implements JournalStore {
  readonly entries = new Map<string, JournalEntry>();
  /** Every `put`, in order, as stored. */
  readonly puts: JournalEntry[] = [];
  /** Set to make the next `put` fail. */
  failNextPut = false;

  async list(): Promise<JournalEntry[]> {
    return [...this.entries.values()].map((entry) => structuredClone(entry));
  }

  /** Every `delete` call, in order. */
  readonly deletes: string[][] = [];

  async delete(operationIds: readonly string[]): Promise<void> {
    this.deletes.push([...operationIds]);
    for (const id of operationIds) {
      this.entries.delete(id);
    }
  }

  async put(entry: JournalEntry): Promise<void> {
    if (this.failNextPut) {
      this.failNextPut = false;
      throw new Error("storage unavailable");
    }
    const copy = structuredClone(entry);
    this.entries.set(copy.operation_id, copy);
    this.puts.push(structuredClone(copy));
  }

  only(): JournalEntry {
    const all = [...this.entries.values()];
    if (all.length !== 1) {
      throw new Error(`Expected one journal entry, found ${all.length}`);
    }
    return structuredClone(all[0] as JournalEntry);
  }
}

/** What one `append` or `update` call does. */
export type AppendBehaviour =
  | "succeed"
  /** Definitely not applied (for example a 400 or 403 answer). */
  | "reject"
  /** Applied by Google, but the answer was lost (timeout). */
  | "ambiguous-applied"
  /** Not applied, and the answer was lost (timeout). */
  | "ambiguous-not-applied"
  /** Applied, then an unexpected non-repository error. */
  | "throw-unknown"
  /** Sent and applied, then the coordinator dies: the call never settles. */
  | "interrupt-applied"
  /** Sent but not applied, then the coordinator dies: never settles. */
  | "interrupt-not-applied";

/**
 * A scripted in-memory repository. `appendBehaviours` is consumed one per
 * call; when empty, appends succeed. `beforeAppend` runs at the start of
 * every append, before it is applied. `updateBehaviours` and
 * `beforeUpdate` do the same for updates.
 */
export class ScriptedRepository implements ContactRepository {
  readonly contacts: Contact[] = [];
  appendBehaviours: AppendBehaviour[] = [];
  beforeAppend: (contact: Contact) => Promise<void> | void = () => undefined;
  /** Set to make every read fail with an upstream error. */
  failReads = false;
  updateBehaviours: AppendBehaviour[] = [];
  beforeUpdate: (contact: Contact) => Promise<void> | void = () => undefined;
  /** Called when an `interrupt-*` write reaches its interruption point. */
  onInterrupt: () => void = () => undefined;
  readonly append = vi.fn(async (contact: Contact) => {
    await this.beforeAppend(contact);
    return this.#write(this.appendBehaviours.shift(), () => {
      this.contacts.push(structuredClone(contact));
    });
  });
  readonly update = vi.fn(async (contactId: string, contact: Contact) => {
    await this.beforeUpdate(contact);
    return this.#write(this.updateBehaviours.shift(), () => {
      const index = this.contacts.findIndex((c) => c.contact_id === contactId);
      if (index === -1) {
        throw new ContactRepositoryError("CONTACT_NOT_FOUND");
      }
      this.contacts[index] = structuredClone(contact);
    });
  });
  readonly findAll = vi.fn(async () => {
    this.#assertReadable();
    return structuredClone(this.contacts);
  });
  readonly findById = vi.fn(async (contactId: string) => {
    this.#assertReadable();
    const found = this.contacts.find((c) => c.contact_id === contactId);
    return found === undefined ? null : structuredClone(found);
  });

  async #write(
    behaviour: AppendBehaviour = "succeed",
    apply: () => void,
  ): Promise<void> {
    switch (behaviour) {
      case "succeed":
        apply();
        return;
      case "reject":
        throw new ContactRepositoryError("ACCESS_DENIED", { status: 403 });
      case "ambiguous-applied":
        apply();
        throw new ContactRepositoryError("REQUEST_TIMEOUT", {
          outcomeUnknown: true,
        });
      case "ambiguous-not-applied":
        throw new ContactRepositoryError("REQUEST_TIMEOUT", {
          outcomeUnknown: true,
        });
      case "throw-unknown":
        apply();
        throw new TypeError("unexpected");
      case "interrupt-applied":
        apply();
        this.onInterrupt();
        return NEVER;
      case "interrupt-not-applied":
        this.onInterrupt();
        return NEVER;
    }
  }

  #assertReadable(): void {
    if (this.failReads) {
      throw new ContactRepositoryError("NETWORK_ERROR");
    }
  }
}

/** A promise that never settles: the code awaiting it has stopped for good. */
const NEVER = new Promise<never>(() => undefined);

/**
 * Wraps a journal store to simulate the coordinator dying right after a
 * durable write: once `inner.put` has completed for an entry matching
 * `interruptAfter`, `onInterrupt` is called and the `put` never settles, so
 * the coordinator that issued it never takes another step.
 */
export function interruptingJournalStore(
  inner: JournalStore,
  interruptAfter: (entry: JournalEntry) => boolean,
  onInterrupt: () => void,
): JournalStore {
  return {
    list: () => inner.list(),
    delete: (ids) => inner.delete(ids),
    put: async (entry) => {
      await inner.put(entry);
      if (interruptAfter(entry)) {
        onInterrupt();
        return NEVER;
      }
    },
  };
}

/** A fake clock that advances one second on every reading. */
export function steppingClock(start = "2026-12-23T10:00:00.000Z"): () => Date {
  let ms = Date.parse(start);
  return () => {
    const now = new Date(ms);
    ms += 1000;
    return now;
  };
}

/** Sequential lowercase operation IDs; `prefix` is 8 hex digits. */
export function sequentialIds(prefix = "00000000"): () => string {
  let n = 0;
  return () => {
    n += 1;
    return `${prefix}-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
  };
}

export function newCoordinator(
  journal: JournalStore,
  repository: ContactRepository,
  options: {
    now?: () => Date;
    newOperationId?: () => string;
    retentionMs?: number;
  } = {},
): ContactWriteCoordinator {
  return new ContactWriteCoordinator({
    journal,
    repository,
    now: options.now ?? steppingClock(),
    newOperationId: options.newOperationId ?? sequentialIds(),
    ...(options.retentionMs === undefined
      ? {}
      : { retentionMs: options.retentionMs }),
  });
}

/** A resolvable promise, for holding a step open. */
export function deferred(): {
  promise: Promise<void>;
  resolve: () => void;
} {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/**
 * One test add: the `add_contact` input, and the contact an append of it
 * holds when created at `TEST_ADD_CREATED_AT` (for seeding the sheet and the
 * journal). The coordinator sets its own `created_at` from its clock.
 */
export interface TestAdd {
  readonly input: AddContactInput;
  readonly contact: Contact;
}

export const TEST_ADD_CREATED_AT = "2026-12-01T10:00:00.000Z";

/** A normalized add for `idempotencyKey` with these fields. */
export function testAdd(
  idempotencyKey: string,
  fields: Pick<ContactFields, "name"> & Partial<ContactFields>,
): TestAdd {
  const input: AddContactInput = {
    idempotency_key: idempotencyKey,
    email: "",
    phone: "",
    company: "",
    notes: "",
    ...fields,
  };
  return { input, contact: buildNewContact(input, TEST_ADD_CREATED_AT) };
}
