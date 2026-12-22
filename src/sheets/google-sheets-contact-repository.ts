/**
 * Google Sheets implementation of the contact repository port.
 *
 * The spreadsheet and worksheet are the ones in validated server
 * configuration; no method accepts either. Before operating, the adapter
 * checks that the worksheet exists and that its header row is exactly the
 * contract's (see `worksheet-contract.ts`). It never creates, repairs or
 * reorders anything: a failed check is reported and nothing is written.
 *
 * Validation cache. A successful check is remembered by this instance, and
 * `getIsolateContactRepository` keeps one instance per isolate, so later
 * operations skip the metadata (worksheet existence) request. That is all
 * the cache saves; correctness never depends on it:
 * - every operation reads row 1 again and checks the header before it
 *   returns data or writes: reads fetch it with the data, `update` with the
 *   row lookup, and `append` just before appending;
 * - any failure clears the cache, and failures are never cached;
 * - a new or evicted isolate simply checks again.
 * A worksheet deleted after the check makes the range request fail, so the
 * operation fails and nothing is written.
 *
 * Writes are single requests and are never retried. This class does not
 * coordinate concurrent writers: that is the write coordinator's job.
 */
import type { AppConfig } from "../config/config";
import {
  type ContactRepository,
  ContactRepositoryError,
} from "../application/contacts/contact-repository";
import {
  type Contact,
  contactIdSchema,
  contactSchema,
} from "../domain/contacts";
import {
  type AccessTokenProvider,
  getIsolateAccessTokenProvider,
} from "../google/access-token-provider";
import { SheetsApiClient, type SheetsApiClientOptions } from "./sheets-api";
import {
  type StoredContact,
  appendRange,
  assertHeaderRow,
  contactToRow,
  dataRange,
  headerRange,
  issueFields,
  parseDataRows,
  rowRange,
} from "./worksheet-contract";

export interface GoogleSheetsContactRepositoryOptions
  extends Omit<SheetsApiClientOptions, "spreadsheetId" | "tokenProvider"> {
  /** From `getConfig`: the only source of the spreadsheet and worksheet. */
  readonly config: Pick<AppConfig, "spreadsheetId" | "sheetName">;
  readonly tokenProvider: AccessTokenProvider;
}

export class GoogleSheetsContactRepository implements ContactRepository {
  readonly #api: SheetsApiClient;
  readonly #sheetName: string;
  #validated = false;

  constructor(options: GoogleSheetsContactRepositoryOptions) {
    const { config, ...apiOptions } = options;
    this.#api = new SheetsApiClient({
      ...apiOptions,
      spreadsheetId: config.spreadsheetId,
    });
    this.#sheetName = config.sheetName;
  }

  async findAll(): Promise<Contact[]> {
    const stored = await this.#readContacts();
    return stored.map(({ contact }) => contact);
  }

  async findById(contactId: string): Promise<Contact | null> {
    assertContactId(contactId);
    const stored = await this.#readContacts();
    return (
      stored.find(({ contact }) => contact.contact_id === contactId)?.contact ??
      null
    );
  }

  async append(contact: Contact): Promise<void> {
    const canonical = assertContact(contact);
    await this.#guard(async () => {
      if (!this.#validated) {
        await this.#assertWorksheetExists();
      }
      // The header is read fresh for every append, whatever the cache holds.
      const [headerRows = []] = await this.#api.batchGetValues([
        headerRange(this.#sheetName),
      ]);
      assertHeaderRow(headerRows[0] ?? []);
      this.#validated = true;
      await this.#api.appendRow(
        appendRange(this.#sheetName),
        contactToRow(canonical),
      );
    });
  }

  async update(contactId: string, contact: Contact): Promise<void> {
    assertContactId(contactId);
    const canonical = assertContact(contact);
    if (canonical.contact_id !== contactId) {
      throw new ContactRepositoryError("CONTACT_ID_MISMATCH");
    }
    const stored = await this.#readContacts();
    // `parseDataRows` has already rejected duplicate IDs.
    const target = stored.find(
      ({ contact: existing }) => existing.contact_id === contactId,
    );
    if (target === undefined) {
      throw new ContactRepositoryError("CONTACT_NOT_FOUND");
    }
    await this.#guard(() =>
      this.#api.updateRow(
        rowRange(this.#sheetName, target.row),
        contactToRow(canonical),
      ),
    );
  }

  /** Validates the worksheet and reads every contact, with its row. */
  #readContacts(): Promise<StoredContact[]> {
    return this.#guard(async () => {
      if (!this.#validated) {
        await this.#assertWorksheetExists();
      }
      const [headerRows = [], dataRows = []] = await this.#api.batchGetValues([
        headerRange(this.#sheetName),
        dataRange(this.#sheetName),
      ]);
      assertHeaderRow(headerRows[0] ?? []);
      this.#validated = true;
      return parseDataRows(dataRows);
    });
  }

  async #assertWorksheetExists(): Promise<void> {
    const sheets = await this.#api.getSheets();
    const found = sheets.some(
      (sheet) => sheet.title === this.#sheetName && sheet.sheetType === "GRID",
    );
    if (!found) {
      throw new ContactRepositoryError("WORKSHEET_NOT_FOUND");
    }
  }

  /** Runs `operation`; on any failure, forgets an earlier validation. */
  async #guard<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      this.#validated = false;
      throw error;
    }
  }
}

function assertContactId(contactId: string): void {
  if (!contactIdSchema.safeParse(contactId).success) {
    throw new ContactRepositoryError("INVALID_CONTACT_ID");
  }
}

/** The contact, if it is canonical. Unknown keys such as `record_version` are refused. */
function assertContact(contact: Contact): Contact {
  const parsed = contactSchema.safeParse(contact);
  if (!parsed.success) {
    throw new ContactRepositoryError("INVALID_CONTACT", {
      fields: issueFields(parsed.error),
    });
  }
  return parsed.data;
}

const isolateRepositories = new WeakMap<
  AppConfig,
  GoogleSheetsContactRepository
>();

/**
 * This isolate's repository for the validated configuration, created on
 * first use. Pass the object `getConfig` returns, which is the same for
 * every request in the isolate, so the validation cache and the access-token
 * cache are shared.
 */
export function getIsolateContactRepository(
  config: AppConfig,
): ContactRepository {
  let repository = isolateRepositories.get(config);
  if (repository === undefined) {
    repository = new GoogleSheetsContactRepository({
      config,
      tokenProvider: getIsolateAccessTokenProvider(config.serviceAccount),
    });
    isolateRepositories.set(config, repository);
  }
  return repository;
}
