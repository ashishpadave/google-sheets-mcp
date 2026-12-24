/**
 * Journal administration without Cloudflare storage: authentication of
 * signed requests, `list` and `inspect` (ADR-006; design, section 8).
 */
import { beforeAll, describe, expect, it } from "vitest";
import { ContactRepositoryError } from "../../src/application/contacts/contact-repository";
import {
  type AdminLogRecord,
  JournalAdministration,
  type JournalAdministrationOptions,
} from "../../src/application/journal-admin/journal-administration";
import {
  type JournalReader,
  JournalStoreError,
} from "../../src/application/writes/journal-store";
import { type Contact, generateRecordVersion } from "../../src/domain/contacts";
import {
  type AddJournalEntry,
  type EnhanceJournalEntry,
  hashAddPayload,
  type JournalEntry,
} from "../../src/domain/journal";
import { ScriptedRepository } from "../helpers/coordinator";
import {
  newSigner,
  type Signer,
  statement,
  testOperator,
} from "../helpers/operator";
import { testContact } from "../helpers/sheets";

const TARGET = "cd".repeat(32);
const NOW = new Date("2026-12-24T12:00:00.000Z");
const at = (ms: number) => new Date(NOW.getTime() + ms).toISOString();
const MINUTE = 60_000;

let alice: Signer;
let bob: Signer;
beforeAll(async () => {
  alice = await newSigner();
  bob = await newSigner();
});

function request(
  command: string,
  params: Record<string, unknown> = {},
  overrides: Record<string, unknown> = {},
) {
  return statement(command, TARGET, params, {
    issued_at: NOW.toISOString(),
    ...overrides,
  });
}

function journalOf(
  entries: JournalEntry[] = [],
  unreadableKeys: string[] = [],
): JournalReader {
  return {
    scan: async () => ({ entries: structuredClone(entries), unreadableKeys }),
    get: async (id) => {
      if (unreadableKeys.includes(`journal/${id}`)) {
        throw new JournalStoreError();
      }
      return entries.find((e) => e.operation_id === id) ?? null;
    },
  };
}

function setUp(options: Partial<JournalAdministrationOptions> = {}) {
  const repository = new ScriptedRepository();
  const logs: AdminLogRecord[] = [];
  const administration = new JournalAdministration({
    journal: journalOf(),
    openRepository: () => repository,
    operators: [{ operator_id: "alice", public_key: alice.publicKey }],
    target: TARGET,
    log: (record) => logs.push(record),
    now: () => NOW,
    ...options,
  });
  return { administration, repository, logs };
}

async function addEntry(
  contact: Contact,
  overrides: Partial<AddJournalEntry> = {},
): Promise<AddJournalEntry> {
  return {
    operation_id: crypto.randomUUID(),
    operation_type: "add",
    status: "UNRESOLVED",
    contact_id: contact.contact_id,
    idempotency_key: "0f8fad5b-d9cb-469f-a165-70867728950e",
    payload_hash: await hashAddPayload(contact),
    created_at: at(-10 * MINUTE),
    updated_at: at(-9 * MINUTE),
    attempt_count: 1,
    observations: [],
    resolution: null,
    ...overrides,
  };
}

async function enhanceEntry(contact: Contact): Promise<EnhanceJournalEntry> {
  const { idempotency_key: _, ...base } = await addEntry(contact);
  return {
    ...base,
    operation_type: "enhance",
    expected_record_version: await generateRecordVersion(contact),
  };
}

const UNAUTHORIZED = { ok: false, code: "UNAUTHORIZED" };
const EMPTY_LIST = {
  ok: true,
  writes_blocked: false,
  entries: [],
  unreadable_count: 0,
  unreadable_keys: [],
};

describe("request authentication", () => {
  it("accepts a request signed by the operator tool in Node.js", async () => {
    const { target, signedAt, request: signed } = testOperator.nodeSigned;
    const { administration, logs } = setUp({
      operators: [{ operator_id: "node", public_key: testOperator.publicKey }],
      target,
      now: () => new Date(signedAt),
    });

    expect(await administration.list(signed)).toEqual(EMPTY_LIST);
    expect(logs[0]?.operator_id).toBe("node");
  });

  it("identifies the operator by the key that signed", async () => {
    const { administration, logs } = setUp({
      operators: [
        { operator_id: "alice", public_key: alice.publicKey },
        { operator_id: "bob", public_key: bob.publicKey },
      ],
    });
    await administration.list(await bob.sign(request("list")));
    await administration.list(await alice.sign(request("list")));

    expect(logs.map((l) => l.operator_id)).toEqual(["bob", "alice"]);
  });

  it("refuses a key that is not, or no longer, enrolled", async () => {
    const { administration, logs } = setUp();

    expect(await administration.list(await bob.sign(request("list")))).toEqual(
      UNAUTHORIZED,
    );
    expect(logs[0]).toMatchObject({ operator_id: null });
  });

  it("refuses a signature by another key under an enrolled key ID", async () => {
    const { administration } = setUp();
    const content = request("list");
    const forged = {
      ...(await bob.sign(content)),
      key_id: (await alice.sign(content)).key_id,
    };

    expect(await administration.list(forged)).toEqual(UNAUTHORIZED);
  });

  it("refuses an altered statement", async () => {
    const { administration } = setUp();
    const signed = await alice.sign(request("list"));

    expect(
      await administration.list({
        ...signed,
        statement: `${signed.statement} `,
      }),
    ).toEqual(UNAUTHORIZED);
  });

  it("refuses a statement for another command, both ways", async () => {
    const { administration } = setUp();
    const inspect = request("inspect", { operation_id: crypto.randomUUID() });

    expect(await administration.list(await alice.sign(inspect))).toEqual(
      UNAUTHORIZED,
    );
    expect(
      await administration.inspect(await alice.sign(request("list"))),
    ).toEqual(UNAUTHORIZED);
  });

  it("refuses a statement for another object", async () => {
    const { administration } = setUp();
    const other = request("list", {}, { target: "ef".repeat(32) });

    expect(await administration.list(await alice.sign(other))).toEqual(
      UNAUTHORIZED,
    );
  });

  it.each([
    ["expired", -5 * MINUTE - 1, false],
    ["at the old limit", -5 * MINUTE, true],
    ["at the future limit", 5 * MINUTE, true],
    ["too far ahead", 5 * MINUTE + 1, false],
  ])("%s: accepted is %3$s", async (_, offset, accepted) => {
    const { administration } = setUp();
    const signed = await alice.sign(
      request("list", {}, { issued_at: at(offset) }),
    );

    expect((await administration.list(signed)).ok).toBe(accepted);
  });

  it("refuses a replay for as long as the request would be valid", async () => {
    let now = NOW.getTime();
    const { administration } = setUp({ now: () => new Date(now) });
    const signed = await alice.sign(
      request("list", {}, { issued_at: at(5 * MINUTE) }),
    );

    expect((await administration.list(signed)).ok).toBe(true);
    expect(await administration.list(signed)).toEqual(UNAUTHORIZED);
    now += 10 * MINUTE;
    expect(await administration.list(signed)).toEqual(UNAUTHORIZED);
    now += 1;
    expect(await administration.list(signed)).toEqual(UNAUTHORIZED);
  });

  it("accepts one of two identical requests sent at once", async () => {
    const { administration } = setUp();
    const signed = await alice.sign(request("list"));
    const results = await Promise.all([
      administration.list(signed),
      administration.list(signed),
    ]);

    expect(results.map((r) => r.ok).sort()).toEqual([false, true]);
  });

  it.each([
    ["undefined", undefined],
    ["empty", []],
    ["not a list", "[]"],
    [
      "an email as ID",
      (key: string) => [{ operator_id: "a@example.com", public_key: key }],
    ],
    ["a short key", [{ operator_id: "alice", public_key: "AAAA" }]],
    [
      "an unknown field",
      (key: string) => [{ operator_id: "alice", public_key: key, admin: true }],
    ],
    [
      "a repeated key",
      (key: string) => [
        { operator_id: "alice", public_key: key },
        { operator_id: "alice-2", public_key: key },
      ],
    ],
    [
      "a repeated ID",
      (key: string, other: string) => [
        { operator_id: "alice", public_key: key },
        { operator_id: "alice", public_key: other },
      ],
    ],
  ])("is disabled when the operator list is %s", async (_, value) => {
    const { administration } = setUp({
      operators:
        typeof value === "function"
          ? value(alice.publicKey, bob.publicKey)
          : value,
    });

    expect(
      await administration.list(await alice.sign(request("list"))),
    ).toEqual({ ok: false, code: "ADMIN_DISABLED" });
  });

  it.each([
    ["nothing", undefined, ["request"]],
    ["the MCP bearer token", "Bearer unit-test-token", ["request"]],
    [
      "a bearer token in place of a signature",
      { authorization: "Bearer unit-test-token" },
      ["key_id", "statement", "signature", "(unknown field)"],
    ],
  ])("refuses %s", async (_, value, fields) => {
    const { administration } = setUp();

    expect(await administration.list(value)).toEqual({
      ok: false,
      code: "INVALID_REQUEST",
      fields,
    });
  });

  it("refuses a request over 16 KiB, counted in bytes", async () => {
    const { administration } = setUp();
    const padded = (padding: string) =>
      alice.sign(`${JSON.stringify(request("list"))}${padding}`);

    expect(
      (await administration.list(await padded(" ".repeat(15_000)))).ok,
    ).toBe(true);
    for (const padding of [" ".repeat(16_384), "\u3000".repeat(6_000)]) {
      expect(await administration.list(await padded(padding))).toEqual({
        ok: false,
        code: "INVALID_REQUEST",
        fields: ["statement"],
      });
    }
  });

  it.each<[string, unknown, string[]]>([
    ["text that is not JSON", "not json", ["statement"]],
    ["a supplied operator_id", { operator_id: "bob" }, ["(unknown field)"]],
    ["an unknown command", { command: "resolve" }, ["command"]],
    [
      "parameters list does not take",
      { params: { sheet: "x" } },
      ["params.(unknown field)"],
    ],
    [
      "a request ID in capitals",
      {
        request_id: "0F8FAD5B-D9CB-469F-A165-70867728950E",
      },
      ["request_id"],
    ],
    [
      "a time without a zone",
      { issued_at: "2026-12-24T12:00:00" },
      ["issued_at"],
    ],
    ["a missing target", { target: undefined }, ["target"]],
  ])("refuses a signed statement with %s", async (_, change, fields) => {
    const { administration } = setUp();
    const content =
      typeof change === "string"
        ? change
        : request("list", {}, change as Record<string, unknown>);

    expect(await administration.list(await alice.sign(content))).toEqual({
      ok: false,
      code: "INVALID_REQUEST",
      fields,
    });
  });

  it("does not say anything about a statement it could not verify", async () => {
    const { administration } = setUp();

    expect(await administration.list(await bob.sign("not json"))).toEqual(
      UNAUTHORIZED,
    );
  });
});

describe("list", () => {
  it("shows PENDING and UNRESOLVED entries only, oldest first", async () => {
    const contact = testContact();
    const pending = await addEntry(contact, {
      status: "PENDING",
      created_at: at(-MINUTE),
      updated_at: at(-MINUTE),
    });
    const unresolved = await addEntry(contact);
    const done = await addEntry(contact, { status: "SUCCEEDED" });
    const { administration, repository } = setUp({
      journal: journalOf([pending, done, unresolved]),
    });

    const result = await administration.list(await alice.sign(request("list")));
    expect(result).toEqual({
      ...EMPTY_LIST,
      writes_blocked: true,
      entries: [unresolved, pending].map((e) => ({
        operation_id: e.operation_id,
        operation_type: "add",
        status: e.status,
        created_at: e.created_at,
        updated_at: e.updated_at,
      })),
    });
    expect(repository.findAll).not.toHaveBeenCalled();
  });

  it("reports writes as blocked by an unreadable entry alone", async () => {
    const { administration } = setUp({ journal: journalOf([], ["journal/x"]) });

    expect(
      await administration.list(await alice.sign(request("list"))),
    ).toEqual({
      ...EMPTY_LIST,
      writes_blocked: true,
      unreadable_count: 1,
      unreadable_keys: ["journal/x"],
    });
  });

  it("reports a storage failure by code only", async () => {
    const { administration, logs } = setUp({
      journal: {
        ...journalOf(),
        scan: async () => {
          throw new Error("storage detail");
        },
      },
    });

    expect(
      await administration.list(await alice.sign(request("list"))),
    ).toEqual({ ok: false, code: "INTERNAL_ERROR" });
    expect(logs).toEqual([
      {
        event: "journal_admin",
        command: "list",
        result: "INTERNAL_ERROR",
        operator_id: "alice",
        operation_id: null,
      },
    ]);
  });
});

describe("inspect", () => {
  async function inspect(
    entry: JournalEntry,
    contacts: Contact[],
    options: Partial<JournalAdministrationOptions> = {},
  ) {
    const context = setUp({ journal: journalOf([entry]), ...options });
    context.repository.contacts.push(...contacts);
    const result = await context.administration.inspect(
      await alice.sign(
        request("inspect", { operation_id: entry.operation_id }),
      ),
    );
    if (!result.ok) {
      throw new Error(result.code);
    }
    return { ...context, result };
  }

  it("returns the entry and its digest", async () => {
    const entry = await addEntry(testContact());
    const { result } = await inspect(entry, []);
    const changed = await inspect({ ...entry, attempt_count: 2 }, []);

    expect(result.entry).toEqual(entry);
    expect(result.entry_digest).toMatch(/^[0-9a-f]{64}$/);
    expect((await inspect(entry, [])).result.entry_digest).toBe(
      result.entry_digest,
    );
    expect(changed.result.entry_digest).not.toBe(result.entry_digest);
  });

  it("matches an add by its payload", async () => {
    const contact = testContact();
    const { result } = await inspect(await addEntry(contact), [
      testContact(1),
      contact,
    ]);

    expect(result.sheet_check).toEqual({
      state: "MATCHES_EXPECTED",
      observed_record_version: await generateRecordVersion(contact),
      payload_hash_matches: true,
      same_email_count: 0,
      error: null,
    });
  });

  it("matches an enhancement by its record version", async () => {
    const contact = testContact(0, { updated_at: at(-10 * MINUTE) });
    const entry = await enhanceEntry(contact);

    expect((await inspect(entry, [contact])).result.sheet_check.state).toBe(
      "MATCHES_EXPECTED",
    );
    expect(
      (await inspect(entry, [{ ...contact, phone: "+1 555 0100" }])).result
        .sheet_check,
    ).toMatchObject({ state: "DIFFERS", payload_hash_matches: false });
  });

  it("counts other rows with the same email", async () => {
    const contact = testContact();
    const { result } = await inspect(await addEntry(contact), [
      { ...contact, notes: "edited" },
      testContact(1, { email: contact.email.toUpperCase() }),
      testContact(2),
    ]);

    expect(result.sheet_check).toMatchObject({
      state: "DIFFERS",
      same_email_count: 1,
    });
  });

  it("does not guess when the contact is absent", async () => {
    const { result } = await inspect(await addEntry(testContact()), [
      testContact(1),
    ]);

    expect(result.sheet_check).toEqual({
      state: "ABSENT",
      observed_record_version: null,
      payload_hash_matches: null,
      same_email_count: null,
      error: null,
    });
  });

  it.each<[string, JournalAdministrationOptions["openRepository"], object]>([
    [
      "the Worker's secrets are missing",
      () => "CONFIGURATION_ERROR",
      { code: "CONFIGURATION_ERROR", reason: null, row: null, fields: null },
    ],
    [
      "a row is invalid",
      () => {
        throw new ContactRepositoryError("INVALID_CONTACT_ROW", {
          row: 7,
          fields: ["email"],
        });
      },
      {
        code: "SHEET_SCHEMA_MISMATCH",
        reason: "INVALID_CONTACT_ROW",
        row: 7,
        fields: ["email"],
      },
    ],
    [
      "something unexpected fails",
      () => {
        throw new Error("person0@example.com");
      },
      { code: "INTERNAL_ERROR", reason: null, row: null, fields: null },
    ],
  ])("still returns the entry when %s", async (_, openRepository, error) => {
    const entry = await addEntry(testContact());
    const { result } = await inspect(entry, [], { openRepository });

    expect(result.entry).toEqual(entry);
    expect(result.sheet_check).toEqual({
      state: "UNREADABLE",
      observed_record_version: null,
      payload_hash_matches: null,
      same_email_count: null,
      error,
    });
  });

  it("distinguishes an unknown entry from an unreadable one", async () => {
    const id = crypto.randomUUID();
    const send = async (journal: JournalReader) =>
      setUp({ journal }).administration.inspect(
        await alice.sign(request("inspect", { operation_id: id })),
      );

    expect(await send(journalOf())).toEqual({
      ok: false,
      code: "ENTRY_NOT_FOUND",
    });
    expect(await send(journalOf([], [`journal/${id}`]))).toEqual({
      ok: false,
      code: "JOURNAL_UNREADABLE",
    });
  });

  it("never writes, and never shows or logs a contact value", async () => {
    const contact = testContact(0, {
      phone: "+1 555 0100",
      notes: "Synthetic private note",
    });
    const entry = await addEntry(contact);
    const { result, repository, logs } = await inspect(entry, [contact]);

    expect(repository.append).not.toHaveBeenCalled();
    expect(repository.update).not.toHaveBeenCalled();
    expect(logs).toEqual([
      {
        event: "journal_admin",
        command: "inspect",
        result: "OK",
        operator_id: "alice",
        operation_id: entry.operation_id,
      },
    ]);
    const shown = JSON.stringify([result, logs]);
    for (const value of [
      contact.name,
      contact.email,
      contact.phone,
      contact.company,
      contact.notes,
    ]) {
      expect(shown).not.toContain(value);
    }
  });
});
