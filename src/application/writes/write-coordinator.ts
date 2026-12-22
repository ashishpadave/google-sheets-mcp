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
 * 5. applies the operation's business rules to contacts re-read from the
 *    sheet in this section (for an add, `#checkAdd`: idempotent retry,
 *    idempotency conflict, duplicate email). A result decided here writes
 *    nothing and journals nothing;
 * 6. journals the new operation as `PENDING` with `attempt_count` 0, durably;
 * 7. at the dispatch boundary, durably records `attempt_count` 1, then calls
 *    the repository write exactly once;
 * 8. records the outcome: `SUCCEEDED` for success, `FAILED` for a definite
 *    rejection, and for an ambiguous outcome it reconciles immediately.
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
  type AddContactInput,
  addContactInputSchema,
  type Contact,
  deriveContactId,
  generateRecordVersion,
} from "../../domain/contacts";
import {
  type AddJournalEntry,
  hashAddPayload,
  type JournalEntry,
  type JournalStatus,
  journalEntrySchema,
  type ReconciliationObservation,
  validateStatusTransition,
} from "../../domain/journal";
import {
  buildDuplicateCandidate,
  buildNewContact,
  type DuplicateCandidate,
  findEmailMatches,
  isSameAddPayload,
} from "../contacts/add-contact";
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

/** Safe error categories a write can end with (architecture, section 10). */
export type WriteErrorCode = "WRITE_UNRESOLVED" | ContactRepositoryErrorCode;

/**
 * Outcome of `add`. A plain, structured-cloneable object, so that it can
 * cross the Durable Object RPC boundary unchanged. It never holds
 * credentials or Google's response text. Contact values appear only where
 * the caller needs them (the saved contact, duplicate candidates); they are
 * never journaled or logged.
 */
export type AddContactResult =
  | {
      readonly ok: true;
      /** The contact was appended by this call. */
      readonly outcome: "CREATED";
      readonly operation_id: string;
      readonly contact: Contact;
    }
  | {
      readonly ok: true;
      /**
       * A retry of an add that already succeeded: the stored contact with
       * the same ID and the same normalized payload. Nothing was written.
       */
      readonly outcome: "IDEMPOTENT_REPLAY";
      readonly contact: Contact;
    }
  | {
      readonly ok: false;
      /**
       * A business result, not a failure: contacts with the same email
       * exist. Nothing was written; no candidate was changed.
       */
      readonly code: "DUPLICATE_CONTACT";
      /** Every matching contact, in worksheet order. */
      readonly candidates: readonly DuplicateCandidate[];
    }
  | {
      readonly ok: false;
      /**
       * The key's contact exists with a different normalized payload.
       * Nothing was written.
       */
      readonly code: "IDEMPOTENCY_CONFLICT";
      readonly contact_id: string;
    }
  | {
      readonly ok: false;
      readonly code: WriteErrorCode;
      /** The journaled operation, when one was created. */
      readonly operation_id?: string;
    };

/** A failure result of any write. */
type WriteFailure = Extract<
  AddContactResult,
  { ok: false; code: WriteErrorCode }
>;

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
   * Adds one contact (architecture, section 5.2), serialized with every
   * other write. `request` is validated and normalized again with
   * `addContactInputSchema`, because it crosses an RPC boundary. Never
   * throws: failures are returned as safe error codes.
   */
  async add(request: AddContactInput): Promise<AddContactResult> {
    const parsed = addContactInputSchema.safeParse(request);
    if (!parsed.success) {
      return { ok: false, code: "VALIDATION_ERROR" };
    }
    try {
      return await this.#queue.run(() => this.#add(parsed.data));
    } catch {
      // A journal storage failure or a bug. Whatever was durably journaled
      // stays, and is reconciled before the next write.
      return { ok: false, code: "INTERNAL_ERROR" };
    }
  }

  /** The critical section of one add. */
  async #add(input: AddContactInput): Promise<AddContactResult> {
    const blocked = await this.#prepareForWrite();
    if (blocked !== null) {
      return blocked;
    }
    const decided = await this.#checkAdd(input);
    if (decided !== null) {
      return decided;
    }

    const createdAt = this.#timestamp();
    const contact = buildNewContact(input, createdAt);
    let entry: AddJournalEntry = {
      operation_id: this.#newOperationId(),
      operation_type: "add",
      status: "PENDING",
      contact_id: contact.contact_id,
      idempotency_key: input.idempotency_key,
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
        ? { ok: true, outcome: "CREATED", operation_id, contact }
        : { ok: false, code: "WRITE_UNRESOLVED", operation_id };
    }
    await this.#transition(entry, "SUCCEEDED");
    return { ok: true, outcome: "CREATED", operation_id, contact };
  }

  /**
   * Step 5 for an add, on the contacts re-read here: the result when the
   * add must not append, or `null` when it may. Writes nothing.
   *
   * 1. The contact ID derived from the key exists: an idempotent replay if
   *    the normalized payload is the same, otherwise an idempotency
   *    conflict.
   * 2. Otherwise, contacts whose email matches (trim and lowercase only):
   *    all of them, with comparison previews, as `DUPLICATE_CONTACT`.
   */
  async #checkAdd(input: AddContactInput): Promise<AddContactResult | null> {
    let contacts: Contact[];
    try {
      contacts = await this.#repository.findAll();
    } catch (error) {
      if (error instanceof ContactRepositoryError) {
        return { ok: false, code: error.code };
      }
      throw error;
    }

    const contactId = deriveContactId(input.idempotency_key);
    const existing = contacts.find((c) => c.contact_id === contactId);
    if (existing !== undefined) {
      return isSameAddPayload(existing, input)
        ? { ok: true, outcome: "IDEMPOTENT_REPLAY", contact: existing }
        : { ok: false, code: "IDEMPOTENCY_CONFLICT", contact_id: contactId };
    }

    const matches = findEmailMatches(contacts, input.email);
    if (matches.length > 0) {
      const candidates = await Promise.all(
        matches.map((match) => buildDuplicateCandidate(match, input)),
      );
      return { ok: false, code: "DUPLICATE_CONTACT", candidates };
    }
    return null;
  }

  /**
   * Steps 1 to 4 of every write. Returns the rejection when an earlier
   * operation is unresolved, or `null` when the write may proceed.
   */
  async #prepareForWrite(): Promise<WriteFailure | null> {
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
