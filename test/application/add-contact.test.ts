import { describe, expect, it } from "vitest";
import {
  buildDuplicateCandidate,
  buildNewContact,
  compareField,
  findEmailMatches,
  isSameAddPayload,
} from "../../src/application/contacts/add-contact";
import {
  type AddContactInput,
  addContactInputSchema,
  type Contact,
  deriveContactId,
  generateRecordVersion,
} from "../../src/domain/contacts";
import { testContact } from "../helpers/sheets";

const KEY = "30000000-0000-4000-8000-000000000001";

function input(overrides: Partial<AddContactInput> = {}): AddContactInput {
  return addContactInputSchema.parse({
    idempotency_key: KEY,
    name: "Synthetic Person",
    email: "synthetic@example.com",
    phone: "+44 20 7946 0001",
    company: "Example Ltd",
    notes: "Met at a synthetic event",
    ...overrides,
  });
}

describe("buildNewContact", () => {
  it("derives the contact ID from the key and sets server-managed values", () => {
    expect(buildNewContact(input(), "2026-12-23T10:00:00.000Z")).toEqual({
      contact_id: deriveContactId(KEY),
      name: "Synthetic Person",
      email: "synthetic@example.com",
      phone: "+44 20 7946 0001",
      company: "Example Ltd",
      notes: "Met at a synthetic event",
      created_at: "2026-12-23T10:00:00.000Z",
      updated_at: "",
    });
  });
});

describe("isSameAddPayload", () => {
  const stored = buildNewContact(input(), "2026-12-01T09:00:00.000Z");

  it("is true for the same normalized payload, whenever it was created", () => {
    expect(isSameAddPayload(stored, input())).toBe(true);
  });

  it("compares normalized values: case and surrounding whitespace do not matter", () => {
    const retry = input({
      idempotency_key: ` ${KEY.toUpperCase()} `,
      name: "  Synthetic Person ",
      email: " SYNTHETIC@Example.COM ",
    });
    expect(isSameAddPayload(stored, retry)).toBe(true);
  });

  it("treats omitted, blank and whitespace-only optional values alike", () => {
    const base = { idempotency_key: KEY, name: "Synthetic Person" };
    const storedBlank = buildNewContact(
      addContactInputSchema.parse({ ...base, email: "a@example.com" }),
      "2026-12-01T09:00:00.000Z",
    );
    const retry = addContactInputSchema.parse({
      ...base,
      email: "a@example.com",
      phone: "",
      company: "   ",
    });
    expect(isSameAddPayload(storedBlank, retry)).toBe(true);
  });

  it.each([
    ["name", { name: "Other Person" }],
    ["email", { email: "other@example.com" }],
    ["phone", { phone: "+44 20 7946 0002" }],
    ["company", { company: "Other Ltd" }],
    ["notes", { notes: "" }],
  ] as const)("is false when %s differs", (_field, change) => {
    expect(isSameAddPayload(stored, input(change))).toBe(false);
  });

  it("ignores the stored server-managed timestamps", () => {
    const touched: Contact = {
      ...stored,
      updated_at: "2026-12-10T09:00:00.000Z",
    };
    expect(isSameAddPayload(touched, input())).toBe(true);
  });
});

describe("findEmailMatches (trim and lowercase only)", () => {
  const contacts = [
    testContact(1, { email: "jo.bloggs@example.com" }),
    testContact(2, { email: "", phone: "+44 20 7946 0001" }),
    testContact(3, { email: "jobloggs@example.com" }),
    testContact(4, { email: "jo.bloggs+crm@example.com" }),
    testContact(5, { email: "jo.bloggs@example.com" }),
  ];

  it("matches case-insensitively after trimming, keeping worksheet order", () => {
    const matches = findEmailMatches(contacts, "  Jo.Bloggs@EXAMPLE.com ");
    expect(matches.map((c) => c.contact_id)).toEqual([
      contacts[0]?.contact_id,
      contacts[4]?.contact_id,
    ]);
  });

  it("does not remove dots or plus-addressing", () => {
    expect(findEmailMatches(contacts, "jobloggs@example.com")).toEqual([
      contacts[2],
    ]);
    expect(findEmailMatches(contacts, "jo.bloggs+crm@example.com")).toEqual([
      contacts[3],
    ]);
    expect(findEmailMatches(contacts, "jo.bloggs+other@example.com")).toEqual(
      [],
    );
  });

  it("matches nothing for a blank email, so phone-only adds are not compared", () => {
    expect(findEmailMatches(contacts, "")).toEqual([]);
  });
});

describe("compareField", () => {
  it.each([
    ["missing", "", "New value"],
    ["equal", "Same", "Same"],
    ["different", "Old", "New"],
    ["not_proposed", "Existing", ""],
    ["not_proposed", "", ""],
  ] as const)(
    "reports %s (existing %j, proposed %j)",
    (status, existing, proposed) => {
      expect(compareField("company", existing, proposed)).toEqual({
        status,
        existing,
        proposed,
      });
    },
  );

  it("compares other fields exactly, emails by the duplicate rule", () => {
    expect(compareField("name", "Jo Bloggs", "jo bloggs").status).toBe(
      "different",
    );
    expect(
      compareField("email", "jo@example.com", "jo@example.com").status,
    ).toBe("equal");
  });
});

describe("buildDuplicateCandidate", () => {
  it("previews every field and returns the candidate's record version", async () => {
    const candidate = testContact(1, {
      name: "Synthetic Person",
      email: "synthetic@example.com",
      phone: "",
      company: "Old Ltd",
      notes: "",
    });
    const proposed = input({ notes: "" });

    const preview = await buildDuplicateCandidate(candidate, proposed);

    expect(preview).toEqual({
      contact: candidate,
      record_version: await generateRecordVersion(candidate),
      fields: {
        name: {
          status: "equal",
          existing: "Synthetic Person",
          proposed: "Synthetic Person",
        },
        email: {
          status: "equal",
          existing: "synthetic@example.com",
          proposed: "synthetic@example.com",
        },
        phone: {
          status: "missing",
          existing: "",
          proposed: "+44 20 7946 0001",
        },
        company: {
          status: "different",
          existing: "Old Ltd",
          proposed: "Example Ltd",
        },
        notes: { status: "not_proposed", existing: "", proposed: "" },
      },
    });
  });
});
