/**
 * Test doubles for the write coordinator: an in-memory journal store that
 * outlives coordinator instances (to simulate a restart), and a contact
 * repository whose append and read behaviour each test scripts.
 */
import { vi } from "vitest";
import {
  type ContactRepository,
  ContactRepositoryError,
} from "../../src/application/contacts/contact-repository";
import type { JournalStore } from "../../src/application/writes/journal-store";
import {
  type AddContactWrite,
  ContactWriteCoordinator,
} from "../../src/application/writes/write-coordinator";
import type { Contact } from "../../src/domain/contacts";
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

  async put(entry: JournalEntry): Promise<void> {
    if (this.failNextPut) {
      this.failNextPut = false;
      throw new Error("storage unavailable");
    }
    const copy = structuredClone(entry);
    this.entries.set(copy.operation_id, copy);
    this.puts.push(structuredClone(copy));
  }

  async delete(operationIds: readonly string[]): Promise<void> {
    for (const id of operationIds) {
      this.entries.delete(id);
    }
  }

  only(): JournalEntry {
    const all = [...this.entries.values()];
    if (all.length !== 1) {
      throw new Error(`Expected one journal entry, found ${all.length}`);
    }
    return structuredClone(all[0] as JournalEntry);
  }
}

/** What one `append` call does. */
export type AppendBehaviour =
  | "succeed"
  /** Definitely not applied (for example a 400 or 403 answer). */
  | "reject"
  /** Applied by Google, but the answer was lost (timeout). */
  | "ambiguous-applied"
  /** Not applied, and the answer was lost (timeout). */
  | "ambiguous-not-applied"
  /** Applied, then an unexpected non-repository error. */
  | "throw-unknown";

/**
 * A scripted in-memory repository. `appendBehaviours` is consumed one per
 * call; when empty, appends succeed. `beforeAppend` runs at the start of
 * every append, before it is applied.
 */
export class ScriptedRepository implements ContactRepository {
  readonly contacts: Contact[] = [];
  appendBehaviours: AppendBehaviour[] = [];
  beforeAppend: (contact: Contact) => Promise<void> | void = () => undefined;
  /** Set to make every read fail with an upstream error. */
  failReads = false;
  readonly append = vi.fn(async (contact: Contact) => {
    await this.beforeAppend(contact);
    const behaviour = this.appendBehaviours.shift() ?? "succeed";
    switch (behaviour) {
      case "succeed":
        this.contacts.push(structuredClone(contact));
        return;
      case "reject":
        throw new ContactRepositoryError("ACCESS_DENIED", { status: 403 });
      case "ambiguous-applied":
        this.contacts.push(structuredClone(contact));
        throw new ContactRepositoryError("REQUEST_TIMEOUT", {
          outcomeUnknown: true,
        });
      case "ambiguous-not-applied":
        throw new ContactRepositoryError("REQUEST_TIMEOUT", {
          outcomeUnknown: true,
        });
      case "throw-unknown":
        this.contacts.push(structuredClone(contact));
        throw new TypeError("unexpected");
    }
  });
  readonly update = vi.fn(async () => {
    throw new Error("update is not used by these tests");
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

  #assertReadable(): void {
    if (this.failReads) {
      throw new ContactRepositoryError("NETWORK_ERROR");
    }
  }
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

/** Sequential lowercase operation IDs. */
export function sequentialIds(): () => string {
  let n = 0;
  return () => {
    n += 1;
    return `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
  };
}

export function newCoordinator(
  journal: JournalStore,
  repository: ContactRepository,
  options: { now?: () => Date; retentionMs?: number } = {},
): ContactWriteCoordinator {
  return new ContactWriteCoordinator({
    journal,
    repository,
    now: options.now ?? steppingClock(),
    newOperationId: sequentialIds(),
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

export type { AddContactWrite };
