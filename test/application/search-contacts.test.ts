import { describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";
import {
  type ContactRepository,
  ContactRepositoryError,
} from "../../src/application/contacts/contact-repository";
import {
  SEARCH_LIMITS,
  searchContacts,
  searchContactsInputSchema,
} from "../../src/application/contacts/search-contacts";
import type { Contact } from "../../src/domain/contacts";
import { testContact } from "../helpers/sheets";

/** A read-only fake: any write fails the test. */
function fakeRepository(contacts: Contact[] | (() => Promise<Contact[]>)) {
  const findAll = vi.fn(
    typeof contacts === "function" ? contacts : async () => contacts,
  );
  const repository: ContactRepository = {
    findAll,
    findById: vi.fn(async () => {
      throw new Error("search must not call findById");
    }),
    append: vi.fn(async () => {
      throw new Error("search must not write");
    }),
    update: vi.fn(async () => {
      throw new Error("search must not write");
    }),
  };
  return { repository, findAll };
}

const ADA = testContact(0, {
  name: "Ada Lovelace",
  email: "ada@analytical.example",
  phone: "+44 20 7946 0001",
  company: "Analytical Engines Ltd",
  notes: "Met at the Babbage lecture",
});
const GRACE = testContact(1, {
  name: "Grace Hopper",
  email: "grace@navy.example",
  phone: "",
  company: "Compiler Works",
  notes: "",
});
const ALAN = testContact(2, {
  name: "Alan Turing",
  email: "",
  phone: "0161 496 0002",
  company: "Bletchley Analytics",
  notes: "ada fan",
});
const CONTACTS = [ADA, GRACE, ALAN];

async function names(query: string, limit?: number): Promise<string[]> {
  const { repository } = fakeRepository(CONTACTS);
  const result = await searchContacts(repository, {
    query,
    ...(limit !== undefined && { limit }),
  });
  return result.contacts.map((contact) => contact.name);
}

describe("searchContacts matching", () => {
  it.each([
    ["name", "lovelace", ["Ada Lovelace"]],
    ["email", "navy.example", ["Grace Hopper"]],
    ["phone", "496 0002", ["Alan Turing"]],
    ["company", "compiler", ["Grace Hopper"]],
  ])("matches a partial %s", async (_field, query, expected) => {
    await expect(names(query)).resolves.toEqual(expected);
  });

  it("ignores case in the query and the fields", async () => {
    await expect(names("ADA LOVE")).resolves.toEqual(["Ada Lovelace"]);
    await expect(names("GRACE@NAVY")).resolves.toEqual(["Grace Hopper"]);
    await expect(names("bletchley ANALYTICS")).resolves.toEqual([
      "Alan Turing",
    ]);
  });

  it("returns every match across fields, in repository order", async () => {
    // "analytic" is in Ada's email and company and in Alan's company.
    await expect(names("analytic")).resolves.toEqual([
      "Ada Lovelace",
      "Alan Turing",
    ]);
  });

  it("does not search notes", async () => {
    // "babbage" appears only in Ada's notes; "ada fan" only in Alan's.
    await expect(names("babbage")).resolves.toEqual([]);
    await expect(names("ada fan")).resolves.toEqual([]);
    // "ada" still finds Ada by name and email, but not Alan by notes.
    await expect(names("ada")).resolves.toEqual(["Ada Lovelace"]);
  });

  it("does not search server-managed fields", async () => {
    await expect(names(ADA.contact_id.slice(0, 8))).resolves.toEqual([]);
    await expect(names("2026-12-01")).resolves.toEqual([]);
  });

  it("trims the query before matching", async () => {
    await expect(names("  hopper \t\n")).resolves.toEqual(["Grace Hopper"]);
  });

  it("keeps inner whitespace and punctuation in the query", async () => {
    await expect(names("+44 20")).resolves.toEqual(["Ada Lovelace"]);
    await expect(names("+4420")).resolves.toEqual([]);
  });

  it("returns a valid empty result when nothing matches", async () => {
    const { repository } = fakeRepository(CONTACTS);
    await expect(
      searchContacts(repository, { query: "nobody" }),
    ).resolves.toEqual({ contacts: [], count: 0 });
  });

  it("returns an empty result for an empty register", async () => {
    const { repository } = fakeRepository([]);
    await expect(searchContacts(repository, { query: "a" })).resolves.toEqual({
      contacts: [],
      count: 0,
    });
  });
});

describe("searchContacts results", () => {
  it("returns exactly the documented contact fields, with their values", async () => {
    const extended = { ...ADA, record_version: "f".repeat(64), row: 2 };
    const { repository } = fakeRepository([extended as Contact]);
    const result = await searchContacts(repository, { query: "ada" });

    expect(result).toEqual({ contacts: [ADA], count: 1 });
    expect(Object.keys(result.contacts[0] ?? {})).toEqual([
      "contact_id",
      "name",
      "email",
      "phone",
      "company",
      "notes",
      "created_at",
      "updated_at",
    ]);
  });

  it("reads through findAll only and never writes", async () => {
    const { repository, findAll } = fakeRepository(CONTACTS);
    await searchContacts(repository, { query: "a" });

    expect(findAll).toHaveBeenCalledOnce();
    expect(repository.findById).not.toHaveBeenCalled();
    expect(repository.append).not.toHaveBeenCalled();
    expect(repository.update).not.toHaveBeenCalled();
  });
});

describe("searchContacts limits", () => {
  const many = Array.from({ length: 150 }, (_, n) =>
    testContact(n + 10, { name: `Match ${n}` }),
  );

  it("returns at most 20 contacts by default, the first ones in order", async () => {
    const { repository } = fakeRepository(many);
    const result = await searchContacts(repository, { query: "match" });

    expect(SEARCH_LIMITS.defaultLimit).toBe(20);
    expect(result.count).toBe(20);
    expect(result.contacts).toEqual(many.slice(0, 20));
  });

  it("honours a caller limit up to the maximum of 100", async () => {
    const { repository } = fakeRepository(many);

    const one = await searchContacts(repository, { query: "match", limit: 1 });
    expect(one.contacts).toEqual(many.slice(0, 1));

    const max = await searchContacts(repository, {
      query: "match",
      limit: 100,
    });
    expect(max.count).toBe(100);
    expect(max.contacts).toEqual(many.slice(0, 100));
  });

  it("returns fewer than the limit when fewer contacts match", async () => {
    const { repository } = fakeRepository(many);
    const result = await searchContacts(repository, {
      query: "match 14",
      limit: 100,
    });
    // "Match 14" and "Match 140" to "Match 149".
    expect(result.count).toBe(11);
  });
});

describe("searchContacts input validation", () => {
  it.each([
    ["an empty query", { query: "" }],
    ["a whitespace-only query", { query: " \t\n " }],
    ["a query over 200 characters", { query: "a".repeat(201) }],
    [
      "a query over 200 characters after trimming",
      { query: `${"é".repeat(201)} ` },
    ],
    ["a missing query", {}],
    ["a non-string query", { query: 42 }],
    ["a limit of 0", { query: "a", limit: 0 }],
    ["a negative limit", { query: "a", limit: -1 }],
    ["a limit over 100", { query: "a", limit: 101 }],
    ["a fractional limit", { query: "a", limit: 2.5 }],
    ["a string limit", { query: "a", limit: "10" }],
    ["an unknown key", { query: "a", spreadsheet_id: "x" }],
    ["a worksheet override", { query: "a", sheet_name: "Other" }],
  ])("rejects %s before reading", async (_case, input) => {
    const { repository, findAll } = fakeRepository(CONTACTS);
    await expect(
      searchContacts(repository, input as never),
    ).rejects.toBeInstanceOf(ZodError);
    expect(findAll).not.toHaveBeenCalled();
  });

  it("accepts 1 and 200 characters after trimming, counted in code points", () => {
    expect(searchContactsInputSchema.parse({ query: " a " })).toEqual({
      query: "a",
      limit: 20,
    });
    const astral = "😀".repeat(200);
    expect(
      searchContactsInputSchema.parse({ query: ` ${astral} ` }).query,
    ).toBe(astral);
    expect(
      searchContactsInputSchema.safeParse({ query: "😀".repeat(201) }).success,
    ).toBe(false);
  });
});

describe("searchContacts repository failures", () => {
  it.each([
    "CAPACITY_EXCEEDED",
    "INVALID_CONTACT_ROW",
    "DUPLICATE_CONTACT_ID",
    "HEADER_MISMATCH",
    "WORKSHEET_NOT_FOUND",
    "RATE_LIMITED",
  ] as const)(
    "propagates %s unchanged rather than returning partial results",
    async (reason) => {
      const failure = new ContactRepositoryError(reason);
      const { repository } = fakeRepository(async () => {
        throw failure;
      });
      await expect(searchContacts(repository, { query: "a" })).rejects.toBe(
        failure,
      );
    },
  );
});
