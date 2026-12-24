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
  type JournalReader,
  type JournalStore,
  JournalStoreError,
} from "../application/writes/journal-store";
import {
  type JournalEntry,
  journalEntrySchema,
  journalUuidSchema,
} from "../domain/journal";

/** Key prefix of journal entries. Part of the stored format. */
export const JOURNAL_KEY_PREFIX = "journal/";

export function journalKey(operationId: string): string {
  return `${JOURNAL_KEY_PREFIX}${operationId}`;
}

export class DurableObjectJournalStore implements JournalStore, JournalReader {
  readonly #storage: DurableObjectStorage;

  constructor(storage: DurableObjectStorage) {
    this.#storage = storage;
  }

  async list(): Promise<JournalEntry[]> {
    const { entries, unreadableKeys } = await this.scan();
    if (unreadableKeys.length > 0) {
      throw new JournalStoreError();
    }
    return entries;
  }

  async scan(): Promise<{ entries: JournalEntry[]; unreadableKeys: string[] }> {
    const stored = await this.#storage.list({ prefix: JOURNAL_KEY_PREFIX });
    const entries: JournalEntry[] = [];
    const unreadableKeys: string[] = [];
    for (const [key, value] of stored) {
      const entry = parseEntry(key, value);
      if (entry === null) {
        unreadableKeys.push(safeKey(key));
      } else {
        entries.push(entry);
      }
    }
    return { entries, unreadableKeys };
  }

  async get(operationId: string): Promise<JournalEntry | null> {
    const key = journalKey(operationId);
    const value = await this.#storage.get(key);
    if (value === undefined) {
      return null;
    }
    const entry = parseEntry(key, value);
    if (entry === null) {
      throw new JournalStoreError();
    }
    return entry;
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

/** The entry stored under `key`, or `null` if it is not valid. */
function parseEntry(key: string, value: unknown): JournalEntry | null {
  const parsed = journalEntrySchema.safeParse(value);
  return parsed.success && key === journalKey(parsed.data.operation_id)
    ? parsed.data
    : null;
}

/**
 * The key as it may be shown. A key that is not in the journal's own format
 * could hold anything, so its text is withheld.
 */
function safeKey(key: string): string {
  const id = key.slice(JOURNAL_KEY_PREFIX.length);
  return journalUuidSchema.safeParse(id).success
    ? key
    : `${JOURNAL_KEY_PREFIX}(unrecognized key)`;
}
