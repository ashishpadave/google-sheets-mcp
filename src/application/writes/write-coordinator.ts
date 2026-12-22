/**
 * The write coordinator (ADR-004; architecture, section 5.4).
 *
 * Every application write to the contact register goes through one
 * instance of this class, held by the single write coordinator Durable
 * Object (`src/coordinator/`). It knows nothing about Cloudflare: it uses
 * the `JournalStore` and `ContactRepository` ports.
 *
 * Each write runs in one critical section of an explicit queue
 * (`SerialQueue`), so writes execute one at a time even while a Sheets
 * request is in flight. Inside that section the coordinator:
 *
 * 1. reads the whole journal from durable storage (nothing is cached in
 *    memory, so a restarted or reactivated coordinator sees exactly what an
 *    earlier one stored);
 * 2. rejects the write with `WRITE_UNRESOLVED` if any entry is `UNRESOLVED`;
 * 3. reconciles every `PENDING` entry, oldest first, and rejects the write
 *    with `WRITE_UNRESOLVED` unless each becomes `SUCCEEDED` or `FAILED`;
 * 4. prunes eligible entries (`journal-retention.ts`);
 * 5. journals the new operation as `PENDING` with `attempt_count` 0, durably;
 * 6. at the dispatch boundary, durably records `attempt_count` 1, then calls
 *    the repository write exactly once;
 * 7. records the outcome: `SUCCEEDED` for success, `FAILED` for a definite
 *    rejection, and for an ambiguous outcome it reconciles immediately.
 *
 * Contact creation business rules (idempotent replay, duplicate email
 * detection) are not implemented here yet; they belong in the same critical
 * section, between steps 4 and 5, and arrive with `add_contact`.
 *
 * Never sent. `attempt_count` 0 on a `PENDING` entry is the durable record,
 * written before dispatch, that the request was never sent: the coordinator
 * raises it to 1 and confirms that durably before it calls the repository.
 * Reconciling such an entry marks it `FAILED` without reading the sheet. An
 * entry with `attempt_count` 1 may have been sent (the repository can still
 * refuse before sending, for example when the header check fails, but the
 * coordinator cannot tell once interrupted), so it can only become
 * `SUCCEEDED` or `UNRESOLVED` on reconciliation.
 *
 * Reconciliation only reads. An ambiguous write is never sent again, by
 * this class or as a side effect of reconciliation. A missing contact is
 * never evidence of failure. If the reconciliation read itself fails, the
 * entry stays `PENDING` (no evidence was gathered either way), the write
 * that needed it is rejected with `WRITE_UNRESOLVED`, and reconciliation
 * runs again before the next write. A `PENDING` entry therefore blocks
 * writes exactly as an `UNRESOLVED` one does until it is reconciled (owner
 * decision on PR #38). This applies only to a failed read: a read that
 * succeeds but cannot establish success always gives `UNRESOLVED`.
 *
 * `UNRESOLVED` entries are never changed, pruned or cleared here. Only an
 * operator resolution, which is not implemented, can move them.
 *
 * Retention. Step 4 applies the owner-approved policy in
 * `journal-retention.ts`: only automatic `SUCCEEDED` and `FAILED` entries
 * older than 30 days are pruned. A blocked write prunes nothing.
 */
import {
  type Contact,
  contactSchema,
  deriveContactId,
  generateRecordVersion,
} from "../../domain/contacts";
import {
  type AddJournalEntry,
  hashAddPayload,
  type JournalEntry,
  type JournalStatus,
  journalEntrySchema,
  journalUuidSchema,
  type ReconciliationObservation,
  validateStatusTransition,
} from "../../domain/journal";
import {
  type ContactRepository,
  ContactRepositoryError,
  type ContactRepositoryErrorCode,
} from "../contacts/contact-repository";
import {
  JOURNAL_PRUNE_BATCH_LIMIT,
  JOURNAL_RETENTION_MS,
  selectPrunableEntries,
} from "./journal-retention";
import type { JournalStore } from "./journal-store";
import { SerialQueue } from "./serial-queue";

/** A validated add, ready to append. */
export interface AddContactWrite {
  /** The client's idempotency key, a lowercase UUID. */
  readonly idempotency_key: string;
  /**
   * The canonical contact to append. Its `contact_id` must be the one
   * derived from `idempotency_key`.
   */
  readonly contact: Contact;
}

/** Safe error categories a write can end with (architecture, section 10). */
export type WriteErrorCode = "WRITE_UNRESOLVED" | ContactRepositoryErrorCode;

/**
 * Outcome of a write. A plain, structured-cloneable object, so that it can
 * cross the Durable Object RPC boundary unchanged. It never holds contact
 * values, credentials or Google's response text.
 */
export type WriteResult =
  | {
      readonly ok: true;
      readonly operation_id: string;
      readonly contact_id: string;
    }
  | {
      readonly ok: false;
      readonly code: WriteErrorCode;
      /** The journaled operation, when one was created. */
      readonly operation_id?: string;
    };

export interface WriteCoordinatorOptions {
  readonly journal: JournalStore;
  readonly repository: ContactRepository;
  /** Clock. Defaults to the current time. */
  readonly now?: () => Date;
  /** New operation IDs, lowercase UUIDs. Defaults to `crypto.randomUUID`. */
  readonly newOperationId?: () => string;
  /** Retention of automatic `SUCCEEDED`/`FAILED` entries. Tests only. */
  readonly retentionMs?: number;
}

/** Fixed, value-free descriptions for reconciliation observations. */
const OBSERVATION_SUMMARIES = {
  addMatched:
    "Contact found with the expected contact ID and the journaled payload hash.",
  addMismatched:
    "Contact found with the expected contact ID but a different payload hash.",
  enhanceMatched: "Contact found with the expected post-write record version.",
  enhanceMismatched:
    "Contact found but its record version differs from the expected post-write record version.",
  absent: "No contact with the expected contact ID was found.",
} as const;

export class ContactWriteCoordinator {
  readonly #journal: JournalStore;
  readonly #repository: ContactRepository;
  readonly #now: () => Date;
  readonly #newOperationId: () => string;
  readonly #retentionMs: number;
  readonly #queue = new SerialQueue();

  constructor(options: WriteCoordinatorOptions) {
    this.#journal = options.journal;
    this.#repository = options.repository;
    this.#now = options.now ?? (() => new Date());
    this.#newOperationId =
      options.newOperationId ?? (() => crypto.randomUUID());
    this.#retentionMs = options.retentionMs ?? JOURNAL_RETENTION_MS;
  }

  /**
   * Appends one contact through the journal, serialized with every other
   * write. Never throws: failures are returned as safe error codes.
   */
  async add(request: AddContactWrite): Promise<WriteResult> {
    const write = parseAddContactWrite(request);
    if (write === null) {
      return { ok: false, code: "VALIDATION_ERROR" };
    }
    try {
      return await this.#queue.run(() => this.#add(write));
    } catch {
      // A journal storage failure or a bug. Whatever was durably journaled
      // stays, and is reconciled before the next write.
      return { ok: false, code: "INTERNAL_ERROR" };
    }
  }

  /** The critical section of one add. */
  async #add(write: AddContactWrite): Promise<WriteResult> {
    const blocked = await this.#prepareForWrite();
    if (blocked !== null) {
      return blocked;
    }

    const { contact } = write;
    const createdAt = this.#timestamp();
    let entry: AddJournalEntry = {
      operation_id: this.#newOperationId(),
      operation_type: "add",
      status: "PENDING",
      contact_id: contact.contact_id,
      idempotency_key: write.idempotency_key,
      payload_hash: await hashAddPayload(contact),
      created_at: createdAt,
      updated_at: createdAt,
      attempt_count: 0,
      observations: [],
      resolution: null,
    };
    assertTransition(null, "PENDING");
    await this.#store(entry);

    // The dispatch boundary: the attempt is durable before the request.
    entry = { ...entry, attempt_count: entry.attempt_count + 1 };
    entry = { ...entry, updated_at: this.#updatedAt(entry) };
    await this.#store(entry);

    const operation_id = entry.operation_id;
    try {
      await this.#repository.append(contact);
    } catch (error) {
      if (error instanceof ContactRepositoryError && !error.outcomeUnknown) {
        // A definite rejection: the append was not applied.
        await this.#transition(entry, "FAILED");
        return { ok: false, code: error.code, operation_id };
      }
      // Ambiguous: reconcile now by reading; never send the append again.
      const status = await this.#reconcile(entry);
      return status === "SUCCEEDED"
        ? { ok: true, operation_id, contact_id: contact.contact_id }
        : { ok: false, code: "WRITE_UNRESOLVED", operation_id };
    }
    await this.#transition(entry, "SUCCEEDED");
    return { ok: true, operation_id, contact_id: contact.contact_id };
  }

  /**
   * Steps 1 to 4 of every write. Returns the rejection when an earlier
   * operation is unresolved, or `null` when the write may proceed.
   */
  async #prepareForWrite(): Promise<WriteResult | null> {
    const entries = await this.#journal.list();
    if (entries.some((entry) => entry.status === "UNRESOLVED")) {
      return { ok: false, code: "WRITE_UNRESOLVED" };
    }
    const pending = entries
      .filter((entry) => entry.status === "PENDING")
      .sort(
        (a, b) =>
          Date.parse(a.created_at) - Date.parse(b.created_at) ||
          a.operation_id.localeCompare(b.operation_id),
      );
    for (const entry of pending) {
      const status = await this.#reconcile(entry);
      if (status !== "SUCCEEDED" && status !== "FAILED") {
        return { ok: false, code: "WRITE_UNRESOLVED" };
      }
    }
    // Only now, with the write allowed to proceed. `entries` was read before
    // reconciliation; an entry it just reconciled was PENDING there, so it
    // is never selected.
    const prunable = selectPrunableEntries(
      entries,
      this.#now().getTime(),
      this.#retentionMs,
      JOURNAL_PRUNE_BATCH_LIMIT,
    );
    if (prunable.length > 0) {
      await this.#journal.delete(prunable);
    }
    return null;
  }

  /**
   * Reconciles a `PENDING` entry by reading the sheet, and records the
   * result. Returns the entry's status afterwards; `PENDING` means the read
   * failed and nothing was decided.
   */
  async #reconcile(entry: JournalEntry): Promise<JournalStatus> {
    if (entry.attempt_count === 0) {
      // Durable evidence that the request was never sent.
      await this.#transition(entry, "FAILED");
      return "FAILED";
    }

    let found: Contact | null;
    try {
      found = await this.#repository.findById(entry.contact_id);
    } catch {
      return "PENDING";
    }

    let succeeded: boolean;
    let summary: string;
    const observedVersion =
      found === null ? null : await generateRecordVersion(found);
    if (found === null) {
      // Absence is never evidence of failure.
      succeeded = false;
      summary = OBSERVATION_SUMMARIES.absent;
    } else if (entry.operation_type === "add") {
      succeeded = (await hashAddPayload(found)) === entry.payload_hash;
      summary = succeeded
        ? OBSERVATION_SUMMARIES.addMatched
        : OBSERVATION_SUMMARIES.addMismatched;
    } else {
      // The expected record version is the fingerprint of the intended
      // post-write record: its ID, every editable field and `updated_at`.
      // Equality therefore also shows the intended field changes and no
      // other change to those fields.
      succeeded = observedVersion === entry.expected_record_version;
      summary = succeeded
        ? OBSERVATION_SUMMARIES.enhanceMatched
        : OBSERVATION_SUMMARIES.enhanceMismatched;
    }

    const observation: ReconciliationObservation = {
      observed_at: this.#updatedAt(entry),
      contact_found: found !== null,
      observed_record_version: observedVersion,
      summary,
    };
    const status = succeeded ? "SUCCEEDED" : "UNRESOLVED";
    await this.#transition(
      { ...entry, observations: [...entry.observations, observation] },
      status,
    );
    return status;
  }

  /** Validates the transition with the M3.1 rules and stores it durably. */
  async #transition(entry: JournalEntry, to: JournalStatus): Promise<void> {
    assertTransition(entry.status, to);
    await this.#store({
      ...entry,
      status: to,
      updated_at: this.#updatedAt(entry),
    });
  }

  /** Validates `entry` against the M3.1 schema and stores it durably. */
  async #store(entry: JournalEntry): Promise<void> {
    await this.#journal.put(journalEntrySchema.parse(entry));
  }

  #timestamp(): string {
    return this.#now().toISOString();
  }

  /** Now, but never before the entry's creation (the schema requires it). */
  #updatedAt(entry: JournalEntry): string {
    const now = this.#now();
    return now.getTime() < Date.parse(entry.created_at)
      ? entry.created_at
      : now.toISOString();
  }
}

function assertTransition(from: JournalStatus | null, to: JournalStatus): void {
  const result = validateStatusTransition(from, to);
  if (!result.ok) {
    throw new Error(`Journal transition refused: ${result.reason}`);
  }
}

/**
 * The request, if it is a canonical add whose contact ID is the one derived
 * from its idempotency key; otherwise `null`. Unknown keys are refused.
 */
function parseAddContactWrite(request: unknown): AddContactWrite | null {
  if (typeof request !== "object" || request === null) {
    return null;
  }
  const { idempotency_key, contact, ...rest } = request as Record<
    string,
    unknown
  >;
  if (Object.keys(rest).length > 0) {
    return null;
  }
  const key = journalUuidSchema.safeParse(idempotency_key);
  const parsed = contactSchema.safeParse(contact);
  if (!key.success || !parsed.success) {
    return null;
  }
  if (parsed.data.contact_id !== deriveContactId(key.data)) {
    return null;
  }
  return { idempotency_key: key.data, contact: parsed.data };
}
