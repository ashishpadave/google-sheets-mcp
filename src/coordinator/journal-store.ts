/**
 * The write journal in the write coordinator Durable Object's durable
 * storage (ADR-004, "Durable Object identity and persistence").
 *
 * Each entry is one key-value record, `journal/<operation_id>`, in the
 * object's SQLite-backed storage. Every write is followed by `sync()`, so
 * `put` resolves only once the entry is durable: the coordinator sends a
 * Sheets request only after the entry guarding it is on disk.
 *
 * Every entry read is validated against the M3.1 journal schema. An entry
 * that does not validate is reported, never skipped or deleted, so writes
 * stay blocked until an operator investigates. Changing the key format or
 * the stored shape in a way earlier entries cannot be read under is a
 * planned migration (ADR-004), not a routine edit.
 */
import {
  type JournalStore,
  JournalStoreError,
} from "../application/writes/journal-store";
import { type JournalEntry, journalEntrySchema } from "../domain/journal";

/** Key prefix of journal entries. Part of the stored format. */
export const JOURNAL_KEY_PREFIX = "journal/";

export function journalKey(operationId: string): string {
  return `${JOURNAL_KEY_PREFIX}${operationId}`;
}

export class DurableObjectJournalStore implements JournalStore {
  readonly #storage: DurableObjectStorage;

  constructor(storage: DurableObjectStorage) {
    this.#storage = storage;
  }

  async list(): Promise<JournalEntry[]> {
    const stored = await this.#storage.list({ prefix: JOURNAL_KEY_PREFIX });
    const entries: JournalEntry[] = [];
    for (const [key, value] of stored) {
      const parsed = journalEntrySchema.safeParse(value);
      if (!parsed.success || key !== journalKey(parsed.data.operation_id)) {
        throw new JournalStoreError();
      }
      entries.push(parsed.data);
    }
    return entries;
  }

  async put(entry: JournalEntry): Promise<void> {
    const parsed = journalEntrySchema.parse(entry);
    await this.#storage.put(journalKey(parsed.operation_id), parsed);
    await this.#storage.sync();
  }

  /**
   * One `delete`, then `sync()`. Callers pass at most 128 keys, the limit
   * Cloudflare documents for one call (`JOURNAL_PRUNE_BATCH_LIMIT`).
   */
  async delete(operationIds: readonly string[]): Promise<void> {
    if (operationIds.length === 0) {
      return;
    }
    await this.#storage.delete(operationIds.map(journalKey));
    await this.#storage.sync();
  }
}
