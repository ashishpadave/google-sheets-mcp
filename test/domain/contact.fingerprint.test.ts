import { describe, expect, it } from "vitest";
import {
  type Contact,
  canonicalRecordVersionInput,
  generateRecordVersion,
  RECORD_VERSION_FIELDS,
} from "../../src/domain/contacts";

const CONTACT: Contact = {
  contact_id: "38d770c6-abf8-568e-b373-cbcbf84e226e",
  name: "Ada Lovelace",
  email: "ada@example.com",
  phone: "+44 20 7946 0000",
  company: "Analytical Engines Ltd",
  notes: "Met at the conference.\nPrefers email.",
  created_at: "2026-12-20T09:30:00.000Z",
  updated_at: "",
};

// Expected digests were computed independently with Node.js crypto:
// sha256(UTF-8(JSON.stringify(ordered fields))), lowercase hex.
const CONTACT_VERSION =
  "9fbeff7004c0f01899d0dffee8732255838edb6e048bc879e4b6782d935836c4";

const UNICODE_CONTACT: Contact = {
  contact_id: "00000000-0000-4000-8000-000000000000",
  name: 'Zoë "Z" Ångström 😀',
  email: "",
  phone: "555",
  company: "",
  notes: "",
  created_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-22T10:00:00.000Z",
};
const UNICODE_CONTACT_VERSION =
  "26e68b03d8c56df8182d818cbd6d3ca9d674b1ba5332e4768f38392e27ffb02f";

describe("canonicalRecordVersionInput", () => {
  it("uses the documented fields in the documented order", () => {
    expect(RECORD_VERSION_FIELDS).toEqual([
      "contact_id",
      "name",
      "email",
      "phone",
      "company",
      "notes",
      "updated_at",
    ]);
    expect(
      Object.keys(JSON.parse(canonicalRecordVersionInput(CONTACT))),
    ).toEqual([...RECORD_VERSION_FIELDS]);
  });

  it("is JSON.stringify over the explicitly ordered object", () => {
    expect(canonicalRecordVersionInput(CONTACT)).toBe(
      '{"contact_id":"38d770c6-abf8-568e-b373-cbcbf84e226e","name":"Ada Lovelace","email":"ada@example.com","phone":"+44 20 7946 0000","company":"Analytical Engines Ltd","notes":"Met at the conference.\\nPrefers email.","updated_at":""}',
    );
  });

  it("does not depend on the property order of the input object", () => {
    const reordered = Object.fromEntries(
      Object.entries(CONTACT).reverse(),
    ) as unknown as Contact;
    expect(canonicalRecordVersionInput(reordered)).toBe(
      canonicalRecordVersionInput(CONTACT),
    );
  });
});

describe("generateRecordVersion", () => {
  it("returns the expected SHA-256 digest as 64 lowercase hex digits", async () => {
    const version = await generateRecordVersion(CONTACT);
    expect(version).toMatch(/^[0-9a-f]{64}$/);
    expect(version).toBe(CONTACT_VERSION);
  });

  it("encodes non-ASCII text and quotes as UTF-8 JSON", async () => {
    expect(await generateRecordVersion(UNICODE_CONTACT)).toBe(
      UNICODE_CONTACT_VERSION,
    );
  });

  it("gives identical fingerprints for identical canonical representations", async () => {
    const copy: Contact = { ...CONTACT };
    expect(await generateRecordVersion(copy)).toBe(
      await generateRecordVersion(CONTACT),
    );
    expect(await generateRecordVersion(CONTACT)).toBe(
      await generateRecordVersion(CONTACT),
    );
  });

  it.each(RECORD_VERSION_FIELDS)("changes when %s changes", async (field) => {
    const changed: Contact = {
      ...CONTACT,
      [field]:
        field === "updated_at"
          ? "2026-12-22T10:00:00.000Z"
          : `${CONTACT[field]}x`,
    };
    expect(await generateRecordVersion(changed)).not.toBe(CONTACT_VERSION);
  });

  it("changes when a field changes only in letter case or internal whitespace", async () => {
    expect(
      await generateRecordVersion({ ...CONTACT, name: "Ada  Lovelace" }),
    ).not.toBe(CONTACT_VERSION);
    expect(
      await generateRecordVersion({
        ...CONTACT,
        company: "analytical engines ltd",
      }),
    ).not.toBe(CONTACT_VERSION);
  });

  it("distinguishes values moved between fields", async () => {
    const a: Contact = { ...CONTACT, company: "X", notes: "" };
    const b: Contact = { ...CONTACT, company: "", notes: "X" };
    expect(await generateRecordVersion(a)).not.toBe(
      await generateRecordVersion(b),
    );
  });

  it("ignores created_at and properties outside the fingerprint fields", async () => {
    const withMetadata = {
      ...CONTACT,
      created_at: "2020-01-01T00:00:00Z",
      row_number: 42,
      record_version: "stale",
    };
    expect(await generateRecordVersion(withMetadata)).toBe(CONTACT_VERSION);
  });
});
