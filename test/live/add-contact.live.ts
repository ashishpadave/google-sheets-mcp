/**
 * Live add_contact check against the real synthetic Google spreadsheet
 * (issue #37).
 *
 * NOT part of `npm test` or `npm run check`. Run it explicitly with
 * `npm run test:live`, after the setup in docs/demo/add-contact-demo.md.
 * The service account must be an Editor of the dedicated synthetic
 * spreadsheet.
 *
 * Isolation. The test never writes to the configured worksheet that holds
 * the seed. It creates a new worksheet tab for this run only
 * (`LiveAdd <timestamp> <random>`), writes the contract header into it,
 * and runs every add there. The write coordinator's identity is derived
 * from the spreadsheet ID and worksheet name, so the run also gets its own
 * coordinator object and journal: an entry this run leaves `UNRESOLVED`
 * (the last test does so deliberately) can never block the normal demo
 * coordinator. The object lives in this test run's own local storage, not
 * in `wrangler dev`'s persisted state. Cleanup deletes only the tab this
 * run created, after confirming its sheet ID and title; it never touches
 * the seed worksheet, whose contents are compared before and after.
 *
 * Nothing here prints credentials, tokens, the spreadsheet ID or contact
 * data beyond synthetic values. Failure messages carry HTTP status codes
 * only.
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ContactRepository } from "../../src/application/contacts/contact-repository";
import {
  type AddContactResult,
  ContactWriteCoordinator,
} from "../../src/application/writes/write-coordinator";
import { type AppConfig, getConfig } from "../../src/config/config";
import { getWriteCoordinator } from "../../src/coordinator/identity";
import { DurableObjectJournalStore } from "../../src/coordinator/journal-store";
import {
  type AddContactInput,
  type Contact,
  deriveContactId,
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
const TAB_PREFIX = "LiveAdd ";
/** Sheets read quota is per minute: wait it out a few times. */
const QUOTA_ATTEMPTS = 4;
const QUOTA_WAIT_MS = 20_000;

let config: AppConfig;
let tokens: AccessTokenProvider;
let tab: { title: string; sheetId: number } | undefined;
let seedBefore: Contact[];
/** One adapter for the run tab, so its worksheet check is made once. */
let repository: ContactRepository;

/** Values unique to this run, so reruns never collide. */
const run = crypto.randomUUID().slice(0, 8);
const KEY_CREATED = crypto.randomUUID();
const KEY_DUPLICATE = crypto.randomUUID();
const KEY_LOST = crypto.randomUUID();
const KEY_UNRESOLVED = crypto.randomUUID();
const KEY_BLOCKED = crypto.randomUUID();

const CREATED_INPUT: AddContactInput = {
  idempotency_key: KEY_CREATED,
  name: `Live Synthetic ${run}`,
  email: `live-${run}@example.com`,
  phone: "+1 555 0177",
  company: "=1+1",
  notes: "@synthetic\n+formula-like",
};

function quote(title: string): string {
  return `'${title.replaceAll("'", "''")}'`;
}

async function google(
  path: string,
  init: RequestInit = {},
): Promise<Record<string, unknown>> {
  let response: Response;
  // This helper's own requests (tab setup, raw reads, cleanup) wait out
  // Google's per-minute quota instead of failing on it.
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
      `Google Sheets request failed with HTTP ${response.status}` +
        (response.status === 403
          ? " (is the service account an Editor of the spreadsheet?)"
          : ""),
    );
  }
  return (await response.json()) as Record<string, unknown>;
}

/** The run tab's data rows as Google stores them: formulas evaluated. */
async function storedRows(): Promise<unknown[][]> {
  const range = encodeURIComponent(`${quote(tab?.title ?? "")}!A2:H`);
  const body = await google(
    `/values/${range}?valueRenderOption=UNFORMATTED_VALUE&majorDimension=ROWS`,
  );
  return (body["values"] as unknown[][] | undefined) ?? [];
}

function runRepository(fetchFn?: typeof fetch): GoogleSheetsContactRepository {
  return new GoogleSheetsContactRepository({
    config: {
      spreadsheetId: config.spreadsheetId,
      sheetName: tab?.title ?? "",
    },
    tokenProvider: tokens,
    ...(fetchFn === undefined ? {} : { fetch: fetchFn }),
  });
}

/** Runs adds in this run's own coordinator object. */
function addWith(
  repository: ContactRepository,
  input: AddContactInput,
): Promise<AddContactResult> {
  const stub = getWriteCoordinator(env.WRITE_COORDINATOR, {
    spreadsheetId: config.spreadsheetId,
    sheetName: tab?.title ?? "",
  });
  return runInDurableObject(stub, (_instance, state) =>
    new ContactWriteCoordinator({
      journal: new DurableObjectJournalStore(state.storage),
      repository,
    }).add(input),
  );
}

function journal(): Promise<JournalEntry[]> {
  const stub = getWriteCoordinator(env.WRITE_COORDINATOR, {
    spreadsheetId: config.spreadsheetId,
    sheetName: tab?.title ?? "",
  });
  return runInDurableObject(stub, (_instance, state) =>
    new DurableObjectJournalStore(state.storage).list(),
  );
}

/** A contact's row as Google returns it: trailing blank cells left out. */
function rowOf(contact: Contact): string[] {
  const row = WORKSHEET_COLUMNS.map((column) => contact[column]);
  while (row.at(-1) === "") {
    row.pop();
  }
  return row;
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
  const replies = created["replies"] as {
    addSheet: { properties: { sheetId: number; title: string } };
  }[];
  const properties = replies[0]?.addSheet.properties;
  expect(properties?.title).toBe(title);
  tab = { title, sheetId: properties?.sheetId ?? -1 };

  await google(
    `/values/${encodeURIComponent(`${quote(title)}!A1:H1`)}?valueInputOption=RAW`,
    {
      method: "PUT",
      body: JSON.stringify({ values: [[...WORKSHEET_COLUMNS]] }),
    },
  );
  repository = runRepository();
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
  const target = sheets.find((s) => s.properties.sheetId === tab?.sheetId);
  if (
    target === undefined ||
    target.properties.title !== tab.title ||
    !target.properties.title.startsWith(TAB_PREFIX) ||
    target.properties.title === config.sheetName
  ) {
    throw new Error("Refusing to delete a worksheet this run did not create.");
  }
  await google(":batchUpdate", {
    method: "POST",
    body: JSON.stringify({
      requests: [{ deleteSheet: { sheetId: tab.sheetId } }],
    }),
  });
}, 180_000);

describe("live add_contact on an isolated synthetic worksheet", {
  // Room to wait out Google's per-minute quota.
  timeout: 120_000,
}, () => {
  let created: Contact;

  it("adds a contact and persists exactly one canonical row, with formula-like values literal", async () => {
    const result = await addWith(repository, CREATED_INPUT);

    expect(result).toMatchObject({ ok: true, outcome: "CREATED" });
    created = (result as { contact: Contact }).contact;
    expect(created).toMatchObject({
      contact_id: deriveContactId(KEY_CREATED),
      name: CREATED_INPUT.name,
      email: CREATED_INPUT.email,
      company: "=1+1",
      notes: "@synthetic\n+formula-like",
      updated_at: "",
    });
    // Evaluated values: a formula would read back as 2, not "=1+1".
    expect(await storedRows()).toEqual([rowOf(created)]);
    expect(await repository.findById(created.contact_id)).toEqual(created);
    expect(await journal()).toEqual([
      expect.objectContaining({ status: "SUCCEEDED", attempt_count: 1 }),
    ]);
  });

  it("returns duplicate-email candidates without changing the worksheet", async () => {
    const before = await storedRows();
    const result = await addWith(repository, {
      idempotency_key: KEY_DUPLICATE,
      name: `Other Synthetic ${run}`,
      email: `  LIVE-${run.toUpperCase()}@Example.com `,
      phone: "",
      company: "Synthetic Demo Ltd",
      notes: "",
    });

    expect(result).toMatchObject({
      ok: false,
      code: "DUPLICATE_CONTACT",
      candidates: [
        {
          contact: created,
          fields: {
            name: { status: "different" },
            email: { status: "equal" },
            phone: { status: "not_proposed" },
            company: { status: "different" },
            notes: { status: "not_proposed" },
          },
        },
      ],
    });
    expect(await storedRows()).toEqual(before);
    expect(await journal()).toHaveLength(1);
  });

  it("returns the same contact for an idempotent retry, without a second row", async () => {
    const result = await addWith(repository, {
      ...CREATED_INPUT,
      name: `  ${CREATED_INPUT.name}  `,
      email: CREATED_INPUT.email.toUpperCase(),
    });

    expect(result).toEqual({
      ok: true,
      outcome: "IDEMPOTENT_REPLAY",
      contact: created,
    });
    expect(await storedRows()).toEqual([rowOf(created)]);
  });

  it("reports an idempotency conflict without changing the worksheet", async () => {
    const result = await addWith(repository, {
      ...CREATED_INPUT,
      name: `Changed Synthetic ${run}`,
    });

    expect(result).toEqual({
      ok: false,
      code: "IDEMPOTENCY_CONFLICT",
      contact_id: created.contact_id,
    });
    expect(await storedRows()).toEqual([rowOf(created)]);
    expect(await journal()).toHaveLength(1);
  });

  it("reconciles a live append whose response was lost to SUCCEEDED, without resending it", async () => {
    let appends = 0;
    const losingFetch: typeof fetch = async (input, init) => {
      const response = await fetch(input, init);
      if (init?.method === "POST" && String(input).includes(":append")) {
        appends += 1;
        await response.body?.cancel();
        throw new TypeError("Network connection lost.");
      }
      return response;
    };
    const input: AddContactInput = {
      idempotency_key: KEY_LOST,
      name: `Lost Response ${run}`,
      email: `lost-${run}@example.com`,
      phone: "",
      company: "Synthetic Demo Ltd",
      notes: "",
    };

    const result = await addWith(runRepository(losingFetch), input);

    expect(result).toMatchObject({ ok: true, outcome: "CREATED" });
    expect(appends).toBe(1);
    const rows = await storedRows();
    expect(rows).toHaveLength(2);
    expect(rows[1]?.[0]).toBe(deriveContactId(KEY_LOST));
    const entry = (await journal()).find(
      (e) => e.contact_id === deriveContactId(KEY_LOST),
    );
    expect(entry).toMatchObject({
      status: "SUCCEEDED",
      observations: [expect.objectContaining({ contact_found: true })],
    });
  });

  // Leaves this run's coordinator blocked on purpose. Keep it last.
  it("marks an ambiguous live append with no row UNRESOLVED and blocks this coordinator only", async () => {
    let appends = 0;
    const timingOutFetch: typeof fetch = async (input, init) => {
      if (init?.method === "POST" && String(input).includes(":append")) {
        appends += 1;
        throw new DOMException("The operation timed out.", "TimeoutError");
      }
      return fetch(input, init);
    };
    const before = await storedRows();

    const result = await addWith(runRepository(timingOutFetch), {
      idempotency_key: KEY_UNRESOLVED,
      name: `Unresolved ${run}`,
      email: `unresolved-${run}@example.com`,
      phone: "",
      company: "Synthetic Demo Ltd",
      notes: "",
    });

    expect(result).toMatchObject({ ok: false, code: "WRITE_UNRESOLVED" });
    expect(appends).toBe(1);
    expect(
      (await journal()).find(
        (e) => e.contact_id === deriveContactId(KEY_UNRESOLVED),
      ),
    ).toMatchObject({
      status: "UNRESOLVED",
      observations: [expect.objectContaining({ contact_found: false })],
    });

    // Every later write to this coordinator is refused, with the normal
    // repository; nothing is appended.
    const blocked = await addWith(repository, {
      idempotency_key: KEY_BLOCKED,
      name: `Blocked ${run}`,
      email: `blocked-${run}@example.com`,
      phone: "",
      company: "",
      notes: "",
    });
    expect(blocked).toEqual({ ok: false, code: "WRITE_UNRESOLVED" });
    expect(await storedRows()).toEqual(before);
  });

  it("left the seed worksheet unchanged", async () => {
    expect(await getIsolateContactRepository(config).findAll()).toEqual(
      seedBefore,
    );
  });
});
