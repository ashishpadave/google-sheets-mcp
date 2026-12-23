/**
 * Live enhance_contact check against the real synthetic Google spreadsheet
 * (issue #45).
 *
 * NOT part of `npm test` or `npm run check`. Run it explicitly, after the
 * setup in docs/demo/enhance-contact-demo.md:
 * `npm run test:live -- test/live/enhance-contact.live.ts`.
 *
 * Isolation. As in `add-contact.live.ts`, the run creates its own worksheet
 * tab (`LiveEnhance <timestamp> <random>`), seeds synthetic rows into it and
 * enhances only those. The tab name gives the run its own coordinator object
 * and journal, in this test run's own local storage. Cleanup deletes only
 * that tab. The configured seed worksheet is only read, and compared before
 * and after.
 *
 * No failure is injected here. A scenario that may leave an entry
 * `UNRESOLVED` needs a dedicated spreadsheet (issue #45), so those run only
 * against the in-memory Sheets API, in `test/reliability/`.
 *
 * Nothing here prints credentials, tokens or the spreadsheet ID.
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ContactWriteCoordinator,
  type EnhanceContactResult,
} from "../../src/application/writes/write-coordinator";
import { type AppConfig, getConfig } from "../../src/config/config";
import { getWriteCoordinator } from "../../src/coordinator/identity";
import { DurableObjectJournalStore } from "../../src/coordinator/journal-store";
import {
  type Contact,
  type EnhanceContactInput,
  generateRecordVersion,
} from "../../src/domain/contacts";
import type { JournalEntry } from "../../src/domain/journal";
import {
  type AccessTokenProvider,
  getIsolateAccessTokenProvider,
} from "../../src/google/access-token-provider";
import {
  GoogleSheetsContactRepository,
  getIsolateContactRepository,
} from "../../src/sheets/google-sheets-contact-repository";
import { WORKSHEET_COLUMNS } from "../../src/sheets/worksheet-contract";

const SHEETS = "https://sheets.googleapis.com/v4/spreadsheets";
const TAB_PREFIX = "LiveEnhance ";
/** Sheets read quota is per minute: wait it out a few times. */
const QUOTA_ATTEMPTS = 4;
const QUOTA_WAIT_MS = 20_000;

const run = crypto.randomUUID().slice(0, 8);

function synthetic(label: string): Contact {
  return {
    contact_id: crypto.randomUUID(),
    name: `Live ${label} ${run}`,
    email: `live-${label.toLowerCase()}-${run}@example.com`,
    phone: "",
    company: "Synthetic Demo Ltd",
    notes: "",
    created_at: "2026-12-01T10:00:00.000Z",
    updated_at: "",
  };
}

/** Neighbours of the target, which no enhancement may change. */
const ABOVE = synthetic("Above");
const BELOW = synthetic("Below");
/** The target as the worksheet should hold it, updated by each test. */
let target = synthetic("Target");

let config: AppConfig;
let tokens: AccessTokenProvider;
let tab: { title: string; sheetId: number } | undefined;
let seedBefore: Contact[];
let repository: GoogleSheetsContactRepository;
/** Update requests the adapter sent to Google. */
let updatesSent = 0;

function range(cells: string): string {
  return encodeURIComponent(`'${tab?.title ?? ""}'!${cells}`);
}

/** The test's own requests: tab setup, raw reads, manual edit, cleanup. */
async function google(
  path: string,
  init: RequestInit = {},
): Promise<Record<string, unknown>> {
  let response: Response;
  for (let attempt = 1; ; attempt++) {
    response = await fetch(`${SHEETS}/${config.spreadsheetId}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${await tokens.getAccessToken()}`,
        "content-type": "application/json",
      },
    });
    if (response.status !== 429 || attempt === QUOTA_ATTEMPTS) {
      break;
    }
    await response.body?.cancel();
    await new Promise((resolve) => setTimeout(resolve, QUOTA_WAIT_MS));
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(
      `Google Sheets request failed with HTTP ${response.status}`,
    );
  }
  return (await response.json()) as Record<string, unknown>;
}

async function putRaw(cells: string, values: string[][]): Promise<void> {
  await google(`/values/${range(cells)}?valueInputOption=RAW`, {
    method: "PUT",
    body: JSON.stringify({ values }),
  });
}

/** The tab's data rows as Google stores them, padded to eight cells. */
async function storedRows(): Promise<unknown[][]> {
  const body = await google(
    `/values/${range("A2:H")}?valueRenderOption=UNFORMATTED_VALUE&majorDimension=ROWS`,
  );
  return ((body["values"] as unknown[][] | undefined) ?? []).map((row) =>
    WORKSHEET_COLUMNS.map((_column, i) => row[i] ?? ""),
  );
}

const rowOf = (contact: Contact) =>
  WORKSHEET_COLUMNS.map((column) => contact[column]);
const expectedRows = () => [ABOVE, target, BELOW].map(rowOf);

/** Runs `fn` in this run's own coordinator object. */
function inObject<T>(
  fn: (store: DurableObjectJournalStore) => Promise<T>,
): Promise<T> {
  const stub = getWriteCoordinator(env.WRITE_COORDINATOR, {
    spreadsheetId: config.spreadsheetId,
    sheetName: tab?.title ?? "",
  });
  return runInDurableObject(stub, (_instance, state) =>
    fn(new DurableObjectJournalStore(state.storage)),
  );
}

/** Sends the requests concurrently to one coordinator. */
function enhance(
  ...inputs: EnhanceContactInput[]
): Promise<EnhanceContactResult[]> {
  return inObject((journal) => {
    const coordinator = new ContactWriteCoordinator({ journal, repository });
    return Promise.all(inputs.map((input) => coordinator.enhance(input)));
  });
}

const journal = (): Promise<JournalEntry[]> =>
  inObject((store) => store.list());

/** A confirmed request previewed against `contact`. */
async function requestFor(
  contact: Contact,
  fields: Pick<EnhanceContactInput, "fill_fields" | "replace_fields">,
): Promise<EnhanceContactInput> {
  return {
    contact_id: contact.contact_id,
    expected_record_version: await generateRecordVersion(contact),
    ...fields,
    confirm: true,
  };
}

/** The request is rejected with `code`; no update, row or entry changes. */
async function expectRejected(
  input: EnhanceContactInput,
  code: string,
): Promise<void> {
  const sentBefore = updatesSent;
  const journalBefore = await journal();
  expect(await enhance(input)).toEqual([{ ok: false, code }]);
  expect(updatesSent).toBe(sentBefore);
  expect(await journal()).toEqual(journalBefore);
  expect(await storedRows()).toEqual(expectedRows());
}

beforeAll(async () => {
  config = getConfig(env);
  tokens = getIsolateAccessTokenProvider(config.serviceAccount);
  seedBefore = await getIsolateContactRepository(config).findAll();

  const title = `${TAB_PREFIX}${new Date().toISOString().replace(/[:.]/g, "")} ${run}`;
  const created = await google(":batchUpdate", {
    method: "POST",
    body: JSON.stringify({
      requests: [{ addSheet: { properties: { title } } }],
    }),
  });
  const [reply] = created["replies"] as {
    addSheet: { properties: { sheetId: number } };
  }[];
  tab = { title, sheetId: reply?.addSheet.properties.sheetId ?? -1 };

  await putRaw("A1:H4", [[...WORKSHEET_COLUMNS], ...expectedRows()]);
  repository = new GoogleSheetsContactRepository({
    config: { spreadsheetId: config.spreadsheetId, sheetName: title },
    tokenProvider: tokens,
    fetch: (input, init) => {
      if (init?.method !== undefined && init.method !== "GET") {
        updatesSent += 1;
      }
      return fetch(input, init);
    },
  });
}, 180_000);

afterAll(async () => {
  if (tab === undefined) {
    return;
  }
  // Delete only the tab this run created: same ID, same run-specific title.
  const metadata = await google("?fields=sheets.properties(sheetId,title)");
  const sheets = metadata["sheets"] as {
    properties: { sheetId: number; title: string };
  }[];
  const found = sheets.find((s) => s.properties.sheetId === tab?.sheetId);
  if (found?.properties.title !== tab.title || tab.title === config.sheetName) {
    throw new Error("Refusing to delete a worksheet this run did not create.");
  }
  await google(":batchUpdate", {
    method: "POST",
    body: JSON.stringify({
      requests: [{ deleteSheet: { sheetId: tab.sheetId } }],
    }),
  });
}, 180_000);

describe("live enhance_contact on an isolated synthetic worksheet", {
  // Room to wait out Google's per-minute quota.
  timeout: 120_000,
}, () => {
  /** The target as first previewed: its version goes stale. */
  const original = target;

  it("fills blank fields only, keeping every other cell, with formula-like text literal", async () => {
    const [result] = await enhance(
      await requestFor(target, {
        fill_fields: { phone: "+1 555 0145", notes: "=1+1" },
      }),
    );

    expect(result).toEqual({
      ok: true,
      outcome: "ENHANCED",
      operation_id: expect.any(String),
      changed_fields: ["phone", "notes"],
      contact: {
        ...original,
        phone: "+1 555 0145",
        notes: "=1+1",
        updated_at: expect.stringMatching(/^\d{4}-.*Z$/),
      },
    });
    target = (result as { contact: Contact }).contact;
    // Evaluated values: a formula would read back as 2, not "=1+1".
    expect(await storedRows()).toEqual(expectedRows());
    expect(updatesSent).toBe(1);
    expect(await journal()).toEqual([
      expect.objectContaining({
        operation_type: "enhance",
        status: "SUCCEEDED",
        attempt_count: 1,
        expected_record_version: await generateRecordVersion(target),
      }),
    ]);
  });

  it("replaces only the explicitly selected populated field", async () => {
    const before = target;
    const [result] = await enhance(
      await requestFor(target, {
        replace_fields: { company: "Replaced Demo Ltd" },
      }),
    );

    expect(result).toMatchObject({ ok: true, changed_fields: ["company"] });
    target = (result as { contact: Contact }).contact;
    expect(target).toEqual({
      ...before,
      company: "Replaced Demo Ltd",
      updated_at: target.updated_at,
    });
    expect(await storedRows()).toEqual(expectedRows());
    expect(updatesSent).toBe(2);
  });

  it("rejects a no-op and a missing or false confirmation without mutation", async () => {
    await expectRejected(
      await requestFor(target, { replace_fields: { company: target.company } }),
      "NO_EFFECTIVE_CHANGES",
    );
    const { confirm, ...unconfirmed } = await requestFor(target, {
      replace_fields: { company: "Unconfirmed Ltd" },
    });
    expect(confirm).toBe(true);
    for (const input of [unconfirmed, { ...unconfirmed, confirm: false }]) {
      await expectRejected(input as EnhanceContactInput, "VALIDATION_ERROR");
    }
  });

  it("rejects stale previews without mutation: after an enhancement, and after a manual edit", async () => {
    const change = { replace_fields: { company: "Stale Ltd" } };
    await expectRejected(await requestFor(original, change), "STALE_CONTACT");

    // Someone edits a cell in the sheet, leaving updated_at alone.
    const preview = await requestFor(target, change);
    target = { ...target, notes: "Edited by hand" };
    await putRaw("F3", [[target.notes]]);
    await expectRejected(preview, "STALE_CONTACT");
  });

  it("applies one of two concurrent changes from the same preview; the other is stale", async () => {
    const before = target;
    const sentBefore = updatesSent;
    const results = await enhance(
      await requestFor(target, { replace_fields: { company: "First Ltd" } }),
      await requestFor(target, { replace_fields: { notes: "Second" } }),
    );

    expect(results).toEqual([
      expect.objectContaining({ ok: true, changed_fields: ["company"] }),
      { ok: false, code: "STALE_CONTACT" },
    ]);
    target = (results[0] as { contact: Contact }).contact;
    expect(target.notes).toBe(before.notes);
    expect(updatesSent).toBe(sentBefore + 1);
    expect(await storedRows()).toEqual(expectedRows());
    expect((await journal()).map((entry) => entry.status)).toEqual([
      "SUCCEEDED",
      "SUCCEEDED",
      "SUCCEEDED",
    ]);
  });

  it("left the seed worksheet unchanged", async () => {
    expect(await getIsolateContactRepository(config).findAll()).toEqual(
      seedBefore,
    );
  });
});
