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
 *    idempotency conflict, duplicate email; for an enhancement,
 *    `#checkEnhance`: missing target, stale preview, invalid or empty
 *    plan, duplicate email). A result decided here writes nothing and
 *    journals nothing;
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
 * External edits. The queue serializes this server's writes only. Google
 * Sheets has no row-level compare-and-swap, so someone editing the
 * spreadsheet directly can still race with an enhancement: an edit to the
 * target made after its `record_version` was checked is overwritten,
 * because `ContactRepository.update` writes the whole row, and rows moved
 * after the repository located the target can misdirect the write. The
 * fingerprint check narrows this window but cannot close it (ADR-004,
 * "Residual consistency risks").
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
  type EnhanceContactInput,
  enhanceContactInputSchema,
  generateRecordVersion,
} from "../../domain/contacts";
import {
  type AddJournalEntry,
  type EnhanceJournalEntry,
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
  type ContactFieldName,
  type EnhancementPlan,
  type EnhancementPlanResult,
  planEnhancement,
} from "../contacts/enhance-contact";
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

/**
 * Outcome of `enhance`. Like `AddContactResult`, a plain object that can
 * cross the Durable Object RPC boundary, holding contact values only where
 * the caller needs them. A missing target is `CONTACT_NOT_FOUND`, one of
 * the `WriteErrorCode` values; with an `operation_id` it means the target
 * disappeared after the checks, before the update was sent.
 */
export type EnhanceContactResult =
  | {
      readonly ok: true;
      /** The contact was updated by this call. */
      readonly outcome: "ENHANCED";
      readonly operation_id: string;
      /** The contact as written, with its new `updated_at`. */
      readonly contact: Contact;
      /** The fields whose value changed, in worksheet order. Never empty. */
      readonly changed_fields: readonly ContactFieldName[];
    }
  | {
      readonly ok: false;
      /**
       * The target's current `record_version` is not the
       * `expected_record_version` of the request: it changed since the
       * preview. A fresh preview and confirmation are needed.
       */
      readonly code: "STALE_CONTACT";
    }
  /** The request cannot be planned against the current contact. */
  | Extract<EnhancementPlanResult, { ok: false }>
  | {
      readonly ok: false;
      /**
       * The enhancement would give the target an email that other contacts
       * already have (owner decision D2 on issue #43).
       */
      readonly code: "DUPLICATE_CONTACT";
      /**
       * Every other contact with that email, in worksheet order, compared
       * with the target as the enhancement would have left it.
       */
      readonly candidates: readonly DuplicateCandidate[];
    }
  | WriteFailure;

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

  /**
   * Enhances one existing contact (architecture, section 5.3), serialized
   * with every other write. `request` is validated and normalized again
   * with `enhanceContactInputSchema`, because it crosses an RPC boundary.
   * Never throws: failures are returned as safe error codes.
   */
  async enhance(request: EnhanceContactInput): Promise<EnhanceContactResult> {
    const parsed = enhanceContactInputSchema.safeParse(request);
    if (!parsed.success) {
      return { ok: false, code: "VALIDATION_ERROR" };
    }
    try {
      return await this.#queue.run(() => this.#enhance(parsed.data));
    } catch {
      // As for `add`.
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
    const entry: AddJournalEntry = {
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
    const failure = await this.#journalAndDispatch(entry, () =>
      this.#repository.append(contact),
    );
    return (
      failure ?? {
        ok: true,
        outcome: "CREATED",
        operation_id: entry.operation_id,
        contact,
      }
    );
  }

  /** The critical section of one enhancement. */
  async #enhance(input: EnhanceContactInput): Promise<EnhanceContactResult> {
    const blocked = await this.#prepareForWrite();
    if (blocked !== null) {
      return blocked;
    }
    const startedAt = this.#timestamp();
    const checked = await this.#checkEnhance(input, startedAt);
    if (!checked.ok) {
      return checked;
    }

    const { contact, changed_fields, post_write_record_version } = checked.plan;
    const entry: EnhanceJournalEntry = {
      operation_id: this.#newOperationId(),
      operation_type: "enhance",
      status: "PENDING",
      contact_id: contact.contact_id,
      // An audit value: reconciliation uses the record version below.
      payload_hash: await hashAddPayload(contact),
      expected_record_version: post_write_record_version,
      created_at: startedAt,
      updated_at: startedAt,
      attempt_count: 0,
      observations: [],
      resolution: null,
    };
    const failure = await this.#journalAndDispatch(entry, () =>
      this.#repository.update(contact.contact_id, contact),
    );
    return (
      failure ?? {
        ok: true,
        outcome: "ENHANCED",
        operation_id: entry.operation_id,
        contact,
        changed_fields,
      }
    );
  }

  /**
   * Steps 6 to 8 of every write: journals `entry` (new, `PENDING`, attempt
   * 0), calls `send` exactly once and records the outcome. Returns the
   * failure, or `null` when the write succeeded.
   */
  async #journalAndDispatch(
    entry: JournalEntry,
    send: () => Promise<void>,
  ): Promise<WriteFailure | null> {
    assertTransition(null, "PENDING");
    await this.#store(entry);

    // The dispatch boundary: the attempt is durable before the request.
    const dispatched: JournalEntry = {
      ...entry,
      attempt_count: entry.attempt_count + 1,
      updated_at: this.#updatedAt(entry),
    };
    await this.#store(dispatched);

    const operation_id = entry.operation_id;
    try {
      await send();
    } catch (error) {
      if (error instanceof ContactRepositoryError && !error.outcomeUnknown) {
        // A definite rejection: the write was not applied.
        await this.#transition(dispatched, "FAILED");
        return { ok: false, code: error.code, operation_id };
      }
      // Ambiguous: reconcile now by reading; never send the write again.
      const status = await this.#reconcile(dispatched);
      return status === "SUCCEEDED"
        ? null
        : { ok: false, code: "WRITE_UNRESOLVED", operation_id };
    }
    await this.#transition(dispatched, "SUCCEEDED");
    return null;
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
   * Step 5 for an enhancement, on the contacts re-read here: the plan to
   * write, or the result when nothing may be written. Writes nothing.
   *
   * 1. No contact has the target ID: `CONTACT_NOT_FOUND`.
   * 2. The target's current `record_version` is not the one the client was
   *    shown: `STALE_CONTACT`.
   * 3. `planEnhancement` rejects the request against the current values.
   * 4. The plan changes the email to one that other contacts have (trim and
   *    lowercase only, as for an add): all of them, as `DUPLICATE_CONTACT`.
   *    An email the plan leaves alone is not checked, so a contact that
   *    already shares its email can still be enhanced.
   */
  async #checkEnhance(
    input: EnhanceContactInput,
    updatedAt: string,
  ): Promise<
    | { readonly ok: true; readonly plan: EnhancementPlan }
    | Extract<EnhanceContactResult, { ok: false }>
  > {
    let contacts: Contact[];
    try {
      contacts = await this.#repository.findAll();
    } catch (error) {
      if (error instanceof ContactRepositoryError) {
        return { ok: false, code: error.code };
      }
      throw error;
    }

    const current = contacts.find((c) => c.contact_id === input.contact_id);
    if (current === undefined) {
      return { ok: false, code: "CONTACT_NOT_FOUND" };
    }
    if (
      (await generateRecordVersion(current)) !== input.expected_record_version
    ) {
      return { ok: false, code: "STALE_CONTACT" };
    }
    const planned = await planEnhancement(input, current, updatedAt);
    if (!planned.ok) {
      return planned;
    }

    const { contact, changed_fields } = planned.plan;
    if (changed_fields.includes("email")) {
      const matches = findEmailMatches(contacts, contact.email).filter(
        (match) => match.contact_id !== contact.contact_id,
      );
      if (matches.length > 0) {
        const candidates = await Promise.all(
          matches.map((match) => buildDuplicateCandidate(match, contact)),
        );
        return { ok: false, code: "DUPLICATE_CONTACT", candidates };
      }
    }
    return planned;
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
