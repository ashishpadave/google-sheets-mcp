/**
 * Read-only journal administration: `list` and `inspect` (ADR-006; design,
 * section 3).
 *
 * Neither changes the journal or the sheet, and neither uses the write
 * queue, so both answer while writes are blocked or in progress. A write in
 * progress therefore shows as `PENDING`.
 *
 * Results hold IDs, hashes, times and fixed text, never contact values.
 */
import { type Contact, generateRecordVersion } from "../../domain/contacts";
import { hashAddPayload, type JournalEntry } from "../../domain/journal";
import { findEmailMatches } from "../contacts/add-contact";
import {
  type ContactRepository,
  ContactRepositoryError,
} from "../contacts/contact-repository";
import { type JournalReader, JournalStoreError } from "../writes/journal-store";
import {
  type AuthenticationFailure,
  type CommandParams,
  RequestAuthenticator,
} from "./authentication";
import { type AdminCommand, sha256Hex } from "./signing-format";

export type AdminFailure =
  | AuthenticationFailure
  | {
      readonly ok: false;
      readonly code:
        | "ENTRY_NOT_FOUND"
        | "JOURNAL_UNREADABLE"
        | "INTERNAL_ERROR";
    };

export type JournalEntrySummary = Pick<
  JournalEntry,
  "operation_id" | "operation_type" | "status" | "created_at" | "updated_at"
>;

export type ListJournalResult =
  | {
      readonly ok: true;
      /** True if any entry is `PENDING`, `UNRESOLVED` or unreadable. */
      readonly writes_blocked: boolean;
      /** Every `PENDING` and `UNRESOLVED` entry, oldest first. */
      readonly entries: readonly JournalEntrySummary[];
      readonly unreadable_count: number;
      readonly unreadable_keys: readonly string[];
    }
  | AdminFailure;

export interface SheetCheck {
  readonly state: "MATCHES_EXPECTED" | "DIFFERS" | "ABSENT" | "UNREADABLE";
  /** `null` unless the contact was found. */
  readonly observed_record_version: string | null;
  /** `null` unless the contact was found. */
  readonly payload_hash_matches: boolean | null;
  /** Other rows with the found contact's email; `null` if none was found. */
  readonly same_email_count: number | null;
  /** Why the sheet is `UNREADABLE`; otherwise `null`. */
  readonly error: {
    readonly code: string;
    readonly reason: string | null;
    readonly row: number | null;
    readonly fields: readonly string[] | null;
  } | null;
}

export type InspectJournalResult =
  | {
      readonly ok: true;
      readonly entry: JournalEntry;
      /** SHA-256 of the stored entry (`digestEntry`). */
      readonly entry_digest: string;
      readonly sheet_check: SheetCheck;
    }
  | AdminFailure;

/** What may be logged about a call. Nothing else is. */
export interface AdminLogRecord {
  readonly event: "journal_admin";
  readonly command: AdminCommand;
  readonly result: "OK" | AdminFailure["code"];
  /** Known only for a verified request. */
  readonly operator_id: string | null;
  readonly operation_id: string | null;
}

export interface JournalAdministrationOptions {
  readonly journal: JournalReader;
  /** The contacts, or why they are not available. Called for `inspect` only. */
  readonly openRepository: () => ContactRepository | "CONFIGURATION_ERROR";
  /** The `JOURNAL_OPERATORS` value, unvalidated. */
  readonly operators: unknown;
  /** This Durable Object's own ID. */
  readonly target: string;
  readonly log: (record: AdminLogRecord) => void;
  /** Clock. Defaults to the current time. */
  readonly now?: () => Date;
}

/**
 * SHA-256 of the entry's JSON in schema field order, which does not depend
 * on the order in storage.
 */
export function digestEntry(entry: JournalEntry): Promise<string> {
  return sha256Hex(new TextEncoder().encode(JSON.stringify(entry)));
}

export class JournalAdministration {
  readonly #options: JournalAdministrationOptions;
  readonly #authenticator: RequestAuthenticator;

  constructor(options: JournalAdministrationOptions) {
    this.#options = options;
    this.#authenticator = new RequestAuthenticator({
      operators: options.operators,
      target: options.target,
      now: options.now ?? (() => new Date()),
    });
  }

  /** The write-block state and every entry that blocks writes. */
  list(request: unknown): Promise<ListJournalResult> {
    return this.#run("list", request, async (): Promise<ListJournalResult> => {
      const { entries, unreadableKeys } = await this.#options.journal.scan();
      const open = entries
        .filter((e) => e.status === "PENDING" || e.status === "UNRESOLVED")
        .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
      return {
        ok: true,
        writes_blocked: open.length > 0 || unreadableKeys.length > 0,
        entries: open.map((entry) => ({
          operation_id: entry.operation_id,
          operation_type: entry.operation_type,
          status: entry.status,
          created_at: entry.created_at,
          updated_at: entry.updated_at,
        })),
        unreadable_count: unreadableKeys.length,
        unreadable_keys: unreadableKeys,
      };
    });
  }

  /** One entry of any status, with a fresh check of the sheet. */
  inspect(request: unknown): Promise<InspectJournalResult> {
    return this.#run(
      "inspect",
      request,
      async ({ operation_id }): Promise<InspectJournalResult> => {
        let entry: JournalEntry | null;
        try {
          entry = await this.#options.journal.get(operation_id);
        } catch (error) {
          if (error instanceof JournalStoreError) {
            return { ok: false, code: "JOURNAL_UNREADABLE" };
          }
          throw error;
        }
        if (entry === null) {
          return { ok: false, code: "ENTRY_NOT_FOUND" };
        }
        return {
          ok: true,
          entry,
          entry_digest: await digestEntry(entry),
          sheet_check: await this.#checkSheet(entry),
        };
      },
    );
  }

  /** Authenticates, runs and logs one command. Never throws. */
  async #run<
    C extends AdminCommand,
    R extends ListJournalResult | InspectJournalResult,
  >(
    command: C,
    request: unknown,
    execute: (params: CommandParams<C>) => Promise<R>,
  ): Promise<R | AdminFailure> {
    let operatorId: string | null = null;
    let operationId: string | null = null;
    let result: R | AdminFailure;
    try {
      const auth = await this.#authenticator.authenticate(command, request);
      operatorId = auth.operatorId;
      if (auth.ok) {
        if ("operation_id" in auth.params) {
          operationId = auth.params.operation_id;
        }
        result = await execute(auth.params);
      } else {
        const { operatorId: _, ...failure } = auth;
        result = failure;
      }
    } catch {
      result = { ok: false, code: "INTERNAL_ERROR" };
    }
    this.#options.log({
      event: "journal_admin",
      command,
      result: result.ok ? "OK" : result.code,
      operator_id: operatorId,
      operation_id: operationId,
    });
    return result;
  }

  /** Reads the sheet once and compares it with what `entry` expected. */
  async #checkSheet(entry: JournalEntry): Promise<SheetCheck> {
    let contacts: Contact[];
    try {
      const repository = this.#options.openRepository();
      if (repository === "CONFIGURATION_ERROR") {
        return unreadable({ code: repository });
      }
      contacts = await repository.findAll();
    } catch (error) {
      return unreadable(
        error instanceof ContactRepositoryError
          ? error
          : { code: "INTERNAL_ERROR" },
      );
    }

    const found = contacts.find((c) => c.contact_id === entry.contact_id);
    if (found === undefined) {
      return {
        state: "ABSENT",
        observed_record_version: null,
        payload_hash_matches: null,
        same_email_count: null,
        error: null,
      };
    }
    const recordVersion = await generateRecordVersion(found);
    const payloadMatches = (await hashAddPayload(found)) === entry.payload_hash;
    // The same evidence the coordinator uses when it reconciles.
    const matches =
      entry.operation_type === "add"
        ? payloadMatches
        : recordVersion === entry.expected_record_version;
    return {
      state: matches ? "MATCHES_EXPECTED" : "DIFFERS",
      observed_record_version: recordVersion,
      payload_hash_matches: payloadMatches,
      same_email_count: findEmailMatches(contacts, found.email).filter(
        (match) => match.contact_id !== found.contact_id,
      ).length,
      error: null,
    };
  }
}

function unreadable(
  error: Pick<ContactRepositoryError, "code"> &
    Partial<Pick<ContactRepositoryError, "reason" | "row" | "fields">>,
): SheetCheck {
  return {
    state: "UNREADABLE",
    observed_record_version: null,
    payload_hash_matches: null,
    same_email_count: null,
    error: {
      code: error.code,
      reason: error.reason ?? null,
      row: error.row ?? null,
      fields: error.fields ?? null,
    },
  };
}
