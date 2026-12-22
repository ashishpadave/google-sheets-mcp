/**
 * Live read-path check against a real Google spreadsheet (issue #30).
 *
 * NOT part of `npm test` or `npm run check`. Run it explicitly with
 * `npm run test:live`, after setting up the dedicated synthetic-data
 * spreadsheet and `.dev.vars` as described in docs/demo/search-contacts-demo.md.
 *
 * It runs in workerd, like the Worker, and uses the production composition:
 * validated configuration, the isolate's access-token provider and the
 * Google Sheets repository adapter, then the application search service.
 * Assertions name synthetic records only. Nothing here prints credentials,
 * tokens or configured values, and nothing writes to the spreadsheet.
 */
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import {
  type ContactRepository,
  ContactRepositoryError,
} from "../../src/application/contacts/contact-repository";
import { searchContacts } from "../../src/application/contacts/search-contacts";
import { type AppConfig, getConfig } from "../../src/config/config";
import { getIsolateAccessTokenProvider } from "../../src/google/access-token-provider";
import {
  GoogleSheetsContactRepository,
  getIsolateContactRepository,
} from "../../src/sheets/google-sheets-contact-repository";

/** A tab whose header row deliberately breaks the contract (setup step 4). */
const BAD_HEADER_SHEET = "BadHeader";
/** A tab that must not exist. */
const MISSING_SHEET = "No Such Worksheet 7c1e";

const SEED_SIZE = 25;

let config: AppConfig;
let repository: ContactRepository;

beforeAll(() => {
  config = getConfig(env);
  repository = getIsolateContactRepository(config);
});

function repositoryFor(sheetName: string): ContactRepository {
  return new GoogleSheetsContactRepository({
    config: { spreadsheetId: config.spreadsheetId, sheetName },
    tokenProvider: getIsolateAccessTokenProvider(config.serviceAccount),
  });
}

async function names(query: string, limit?: number) {
  const result = await searchContacts(repository, {
    query,
    ...(limit !== undefined && { limit }),
  });
  expect(result.count).toBe(result.contacts.length);
  return result.contacts.map((contact) => contact.name);
}

async function failureReason(promise: Promise<unknown>) {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ContactRepositoryError);
  return (error as ContactRepositoryError).reason;
}

describe("live worksheet contract", () => {
  it("validates the configured worksheet and reads the whole synthetic seed", async () => {
    const contacts = await repository.findAll();
    expect(contacts).toHaveLength(SEED_SIZE);
    expect(contacts[0]?.name).toBe("Mara Lindqvist");
  });

  it("reports a missing worksheet as SHEET_NOT_FOUND", async () => {
    await expect(
      failureReason(repositoryFor(MISSING_SHEET).findAll()),
    ).resolves.toBe("WORKSHEET_NOT_FOUND");
  });

  it("reports a non-contract header row as SHEET_SCHEMA_MISMATCH", async () => {
    await expect(
      failureReason(repositoryFor(BAD_HEADER_SHEET).findAll()),
    ).resolves.toBe("HEADER_MISMATCH");
  });

  it("finds a contact by ID, or null", async () => {
    const [first] = await repository.findAll();
    const found = await repository.findById(first?.contact_id ?? "");
    expect(found).toEqual(first);
    await expect(
      repository.findById("00000000-0000-4000-8000-000000000000"),
    ).resolves.toBeNull();
  });
});

describe("live search", () => {
  it("matches each searchable field, ignoring case", async () => {
    await expect(names("LINDQVIST")).resolves.toEqual(["Mara Lindqvist"]);
    await expect(names("example.org")).resolves.toEqual(["Tomasz Okafor"]);
    await expect(names("555 0143")).resolves.toEqual(["Tomasz Okafor"]);
    await expect(names("harbourLIGHT")).resolves.toEqual([
      "Mara Lindqvist",
      "Ines Varga",
    ]);
  });

  it("does not search notes", async () => {
    await expect(names("zephyrnote")).resolves.toEqual([]);
  });

  it("returns a valid empty result when nothing matches", async () => {
    await expect(
      searchContacts(repository, { query: "no-such-contact-xyz" }),
    ).resolves.toEqual({ contacts: [], count: 0 });
  });

  it("applies the default limit of 20 and a caller limit", async () => {
    await expect(names("synthetic demo")).resolves.toHaveLength(20);
    await expect(names("synthetic demo", 5)).resolves.toEqual([
      "Demo Contact 01",
      "Demo Contact 02",
      "Demo Contact 03",
      "Demo Contact 04",
      "Demo Contact 05",
    ]);
    await expect(names("synthetic demo", 100)).resolves.toHaveLength(22);
  });

  it("leaves the worksheet unchanged", async () => {
    const before = await repository.findAll();
    await searchContacts(repository, { query: "demo", limit: 100 });
    await expect(repository.findAll()).resolves.toEqual(before);
  });
});
