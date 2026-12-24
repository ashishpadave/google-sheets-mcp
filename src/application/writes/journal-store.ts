/**
 * The write journal's storage port (ADR-004, "Persistent minimal journal").
 *
 * The write coordinator keeps its journal through this interface only. The
 * production implementation is the write coordinator Durable Object's
 * durable storage (`src/coordinator/journal-store.ts`); tests use an
 * in-memory one. Nothing here depends on Cloudflare types.
 */
import type { JournalEntry } from "../../domain/journal";

export interface JournalStore {
  /**
   * Every stored entry, each validated against the journal schema.
   *
   * @throws {JournalStoreError} if any stored entry cannot be read as a
   *   valid entry. An unreadable entry is never skipped or removed, because
   *   it might be a `PENDING` or `UNRESOLVED` entry that must block writes.
   */
  list(): Promise<JournalEntry[]>;
  /**
   * Stores `entry` under its `operation_id`, replacing any earlier version.
   * Resolves only once the write is durable, so a caller may send the
   * Sheets request it guards as soon as this resolves.
   */
  put(entry: JournalEntry): Promise<void>;
  /**
   * Removes the entries with these operation IDs, at most
   * `JOURNAL_PRUNE_BATCH_LIMIT` per call. Resolves once durable. Used only
   * by retention pruning, which never selects `PENDING` or `UNRESOLVED`.
   */
  delete(operationIds: readonly string[]): Promise<void>;
}

/** Read access for journal administration (ADR-006). It cannot write. */
export interface JournalReader {
  /**
   * Every valid entry, and the storage key of every unreadable one. Unlike
   * `JournalStore.list`, it reports unreadable entries instead of failing.
   */
  scan(): Promise<{ entries: JournalEntry[]; unreadableKeys: string[] }>;
  /**
   * One entry, or `null` if there is none.
   *
   * @throws {JournalStoreError} if the stored entry is not valid.
   */
  get(operationId: string): Promise<JournalEntry | null>;
}

/**
 * The journal could not be read. Writes stay blocked until an operator
 * investigates; the message is fixed and holds no stored values.
 */
export class JournalStoreError extends Error {
  constructor(options?: { cause?: unknown }) {
    super("The write journal holds an entry that cannot be read.", options);
    this.name = "JournalStoreError";
  }
}
