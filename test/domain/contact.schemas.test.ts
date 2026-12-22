import { describe, expect, it } from "vitest";
import type { z } from "zod";
import {
  addContactInputSchema,
  type Contact,
  contactEnhancementFieldsSchema,
  contactIdSchema,
  contactSchema,
  idempotencyKeySchema,
  SERVER_MANAGED_FIELDS,
  utcTimestampSchema,
} from "../../src/domain/contacts";

const KEY = "c3b6a0d4-6a8e-4f62-9c0e-1f2a3b4c5d6e";

/** A valid email address exactly `length` characters long. */
function emailOfLength(length: number): string {
  const domain = "@example.com";
  return `${"a".repeat(length - domain.length)}${domain}`;
}

/** Issue messages of a failed parse, or [] if it succeeded. */
function messages(result: z.ZodSafeParseResult<unknown>): string[] {
  return result.success ? [] : result.error.issues.map((i) => i.message);
}

/** Issue paths of a failed parse, as dotted strings. */
function paths(result: z.ZodSafeParseResult<unknown>): string[] {
  return result.success ? [] : result.error.issues.map((i) => i.path.join("."));
}

const validStored: Contact = {
  contact_id: "38d770c6-abf8-568e-b373-cbcbf84e226e",
  name: "Ada Lovelace",
  email: "ada@example.com",
  phone: "+44 20 7946 0000",
  company: "Analytical Engines Ltd",
  notes: "Met at the conference.\nPrefers email.",
  created_at: "2026-12-20T09:30:00.000Z",
  updated_at: "",
};

describe("idempotencyKeySchema", () => {
  it("accepts a UUID and returns it in lowercase", () => {
    expect(idempotencyKeySchema.parse(KEY)).toBe(KEY);
    expect(idempotencyKeySchema.parse(KEY.toUpperCase())).toBe(KEY);
    expect(idempotencyKeySchema.parse(`  ${KEY} `)).toBe(KEY);
  });

  it.each([
    "",
    "   ",
    "not-a-uuid",
    "c3b6a0d46a8e4f629c0e1f2a3b4c5d6e",
    "c3b6a0d4-6a8e-4f62-9c0e-1f2a3b4c5d6",
    "c3b6a0d4-6a8e-4f62-9c0e-1f2a3b4c5d6ef",
    "c3b6a0d4-6a8e-4f62-cc0e-1f2a3b4c5d6e",
    "g3b6a0d4-6a8e-4f62-9c0e-1f2a3b4c5d6e",
  ])("rejects %j", (value) => {
    expect(messages(idempotencyKeySchema.safeParse(value))).toEqual([
      "Idempotency key must be a UUID",
    ]);
  });

  it.each([undefined, null, 123, {}])("rejects non-string %j", (value) => {
    expect(idempotencyKeySchema.safeParse(value).success).toBe(false);
  });
});

describe("contactIdSchema and utcTimestampSchema", () => {
  it("accept only lowercase UUID contact IDs", () => {
    expect(contactIdSchema.safeParse(validStored.contact_id).success).toBe(
      true,
    );
    expect(
      contactIdSchema.safeParse(validStored.contact_id.toUpperCase()).success,
    ).toBe(false);
    expect(contactIdSchema.safeParse("not-a-uuid").success).toBe(false);
  });

  it.each([
    ["2026-12-22T10:00:00Z", true],
    ["2026-12-22T10:00:00.123Z", true],
    ["2026-12-22T10:00:00+00:00", false],
    ["2026-12-22T10:00:00+01:00", false],
    ["2026-12-22T10:00:00", false],
    ["2026-12-22", false],
    ["2026-13-01T00:00:00Z", false],
    ["not a date", false],
  ])("timestamp %j valid: %s", (value, valid) => {
    expect(utcTimestampSchema.safeParse(value).success).toBe(valid);
  });
});

describe("addContactInputSchema", () => {
  it("accepts valid input and returns normalized values", () => {
    expect(
      addContactInputSchema.parse({
        idempotency_key: KEY.toUpperCase(),
        name: "  Ada   Lovelace ",
        email: " Ada.Lovelace+CRM@Example.COM ",
        phone: " +44 (0)20 7946-0000 ",
        company: " Analytical Engines Ltd ",
        notes: "\n Met at the conference.\nPrefers email. \n",
      }),
    ).toEqual({
      idempotency_key: KEY,
      name: "Ada   Lovelace",
      email: "ada.lovelace+crm@example.com",
      phone: "+44 (0)20 7946-0000",
      company: "Analytical Engines Ltd",
      notes: "Met at the conference.\nPrefers email.",
    });
  });

  it("turns absent and blank optional fields into blank strings", () => {
    expect(
      addContactInputSchema.parse({
        idempotency_key: KEY,
        name: "Ada",
        email: "ada@example.com",
      }),
    ).toEqual({
      idempotency_key: KEY,
      name: "Ada",
      email: "ada@example.com",
      phone: "",
      company: "",
      notes: "",
    });
    expect(
      addContactInputSchema.parse({
        idempotency_key: KEY,
        name: "Ada",
        email: "   ",
        phone: "555",
        company: "",
        notes: " \n ",
      }),
    ).toEqual({
      idempotency_key: KEY,
      name: "Ada",
      email: "",
      phone: "555",
      company: "",
      notes: "",
    });
  });

  describe("business invariants", () => {
    it("requires a name", () => {
      const missing = addContactInputSchema.safeParse({
        idempotency_key: KEY,
        email: "ada@example.com",
      });
      expect(paths(missing)).toEqual(["name"]);

      for (const name of ["", "   ", "\t\n"]) {
        const result = addContactInputSchema.safeParse({
          idempotency_key: KEY,
          name,
          email: "ada@example.com",
        });
        expect(messages(result)).toEqual(["Name must not be blank"]);
      }
    });

    it("accepts email only or phone only", () => {
      expect(
        addContactInputSchema.safeParse({
          idempotency_key: KEY,
          name: "Ada",
          email: "ada@example.com",
        }).success,
      ).toBe(true);
      expect(
        addContactInputSchema.safeParse({
          idempotency_key: KEY,
          name: "Ada",
          phone: "555",
        }).success,
      ).toBe(true);
    });

    it("requires email or phone", () => {
      for (const extra of [
        {},
        { email: "", phone: "" },
        { email: "  ", phone: " \t " },
        { company: "Analytical Engines Ltd" },
      ]) {
        const result = addContactInputSchema.safeParse({
          idempotency_key: KEY,
          name: "Ada",
          ...extra,
        });
        expect(messages(result)).toEqual(["Email or phone is required"]);
        expect(paths(result)).toEqual(["email"]);
      }
    });

    it("requires a valid idempotency key", () => {
      for (const idempotency_key of [undefined, "", "not-a-uuid"]) {
        const result = addContactInputSchema.safeParse({
          idempotency_key,
          name: "Ada",
          phone: "555",
        });
        expect(paths(result)).toEqual(["idempotency_key"]);
      }
    });
  });

  describe("field limits (measured after trimming)", () => {
    const base = { idempotency_key: KEY, name: "Ada", phone: "555" };

    it.each([
      ["name", "a".repeat(200), true],
      ["name", "a".repeat(201), false],
      ["name", "😀".repeat(200), true],
      ["name", "😀".repeat(201), false],
      ["name", `  ${"a".repeat(200)}  `, true],
      ["email", emailOfLength(254), true],
      ["email", emailOfLength(255), false],
      ["phone", "1".repeat(50), true],
      ["phone", "1".repeat(51), false],
      ["phone", ` ${"1".repeat(50)} `, true],
      ["company", "", true],
      ["company", "c".repeat(200), true],
      ["company", "c".repeat(201), false],
      ["notes", "", true],
      ["notes", "n".repeat(2000), true],
      ["notes", "n".repeat(2001), false],
      ["notes", `\n${"n".repeat(2000)}\n`, true],
    ])("%s, case %#: valid %s", (field, value, valid) => {
      const result = addContactInputSchema.safeParse({
        ...base,
        [field]: value,
      });
      expect(result.success).toBe(valid);
      if (!valid) {
        expect(paths(result)).toEqual([field]);
        expect(messages(result)[0]).toMatch(/must be at most \d+ characters$/);
      }
    });
  });

  describe("email syntax", () => {
    it.each([
      "ada@example.com",
      "ada.lovelace+crm@example.co.uk",
      "ADA@EXAMPLE.COM",
      "o'brien@example.ie",
    ])("accepts %j", (email) => {
      expect(
        addContactInputSchema.safeParse({
          idempotency_key: KEY,
          name: "Ada",
          email,
        }).success,
      ).toBe(true);
    });

    it.each([
      "ada",
      "ada@",
      "@example.com",
      "ada@example",
      "ada@@example.com",
      "ada lovelace@example.com",
      "ada@exam ple.com",
      "ada@.example.com",
    ])("rejects %j", (email) => {
      const result = addContactInputSchema.safeParse({
        idempotency_key: KEY,
        name: "Ada",
        email,
        phone: "555",
      });
      expect(messages(result)).toEqual(["Email must be a valid email address"]);
    });
  });

  describe("control characters", () => {
    it.each(["name", "email", "phone", "company"])(
      "rejects control characters inside %s",
      (field) => {
        for (const char of [
          "\u0000",
          "\t",
          "\n",
          "\r",
          "\u001b",
          "\u007f",
          "\u0085",
        ]) {
          const value =
            field === "email" ? `ad${char}a@example.com` : `A${char}B`;
          const result = addContactInputSchema.safeParse({
            idempotency_key: KEY,
            name: "Ada",
            phone: "555",
            [field]: value,
          });
          expect(paths(result)).toContain(field);
          expect(messages(result)).toContain(
            `${field[0]?.toUpperCase()}${field.slice(1)} must not contain control characters`,
          );
        }
      },
    );

    it("allows tab, line feed and carriage return inside notes", () => {
      const result = addContactInputSchema.safeParse({
        idempotency_key: KEY,
        name: "Ada",
        phone: "555",
        notes: "Line one\r\nLine two\tindented",
      });
      expect(result.success).toBe(true);
    });

    it("rejects other control characters inside notes", () => {
      for (const char of [
        "\u0000",
        "\u000b",
        "\u000c",
        "\u001b",
        "\u007f",
        "\u0085",
      ]) {
        const result = addContactInputSchema.safeParse({
          idempotency_key: KEY,
          name: "Ada",
          phone: "555",
          notes: `a${char}b`,
        });
        expect(messages(result)).toEqual([
          "Notes must not contain control characters",
        ]);
      }
    });

    it("accepts surrounding whitespace control characters, which trimming removes", () => {
      expect(
        addContactInputSchema.parse({
          idempotency_key: KEY,
          name: "\tAda\n",
          phone: "\r\n555\t",
        }),
      ).toMatchObject({ name: "Ada", phone: "555" });
    });
  });

  describe("unknown and server-managed fields", () => {
    it.each([...SERVER_MANAGED_FIELDS, "row_number", "Name", "extra"])(
      "rejects %s",
      (key) => {
        const result = addContactInputSchema.safeParse({
          idempotency_key: KEY,
          name: "Ada",
          phone: "555",
          [key]: "x",
        });
        expect(result.success).toBe(false);
        expect(result.error?.issues).toEqual([
          expect.objectContaining({ code: "unrecognized_keys", keys: [key] }),
        ]);
      },
    );
  });

  it.each([
    ["name", 123],
    ["name", null],
    ["email", null],
    ["phone", 5550100],
    ["notes", ["x"]],
  ])("rejects a non-string %s", (field, value) => {
    const result = addContactInputSchema.safeParse({
      idempotency_key: KEY,
      name: "Ada",
      phone: "555",
      [field]: value,
    });
    expect(paths(result)).toContain(field);
  });

  it.each([null, undefined, "Ada", [], 42])(
    "rejects non-object input %j",
    (input) => {
      expect(addContactInputSchema.safeParse(input).success).toBe(false);
    },
  );

  it("is idempotent: parsing its own output gives the same output", () => {
    const once = addContactInputSchema.parse({
      idempotency_key: ` ${KEY.toUpperCase()} `,
      name: "  Ada ",
      email: " ADA@Example.com ",
      notes: "  x ",
    });
    expect(addContactInputSchema.parse(once)).toEqual(once);
  });
});

describe("contactEnhancementFieldsSchema", () => {
  it("accepts any non-empty subset of the editable fields, normalized", () => {
    expect(
      contactEnhancementFieldsSchema.parse({ email: " ADA@Example.com " }),
    ).toEqual({ email: "ada@example.com" });
    expect(
      contactEnhancementFieldsSchema.parse({
        name: " Ada Lovelace ",
        phone: " 555 ",
        company: " AE Ltd ",
        notes: " Prefers email. ",
      }),
    ).toEqual({
      name: "Ada Lovelace",
      phone: "555",
      company: "AE Ltd",
      notes: "Prefers email.",
    });
  });

  it("requires at least one field", () => {
    expect(messages(contactEnhancementFieldsSchema.safeParse({}))).toEqual([
      "At least one contact field is required",
    ]);
  });

  it.each(["name", "email", "phone", "company", "notes"])(
    "rejects a blank %s",
    (field) => {
      for (const value of ["", "   "]) {
        const result = contactEnhancementFieldsSchema.safeParse({
          [field]: value,
        });
        expect(paths(result)).toContain(field);
        expect(messages(result)).toContain(
          `${field[0]?.toUpperCase()}${field.slice(1)} must not be blank`,
        );
      }
    },
  );

  it("does not require email or phone", () => {
    expect(
      contactEnhancementFieldsSchema.safeParse({ company: "AE Ltd" }).success,
    ).toBe(true);
  });

  it.each([
    ["name", "a".repeat(201)],
    ["email", emailOfLength(255)],
    ["email", "not-an-email"],
    ["phone", "1".repeat(51)],
    ["company", "c".repeat(201)],
    ["notes", "n".repeat(2001)],
    ["name", "A\u0000B"],
    ["notes", "a\u007fb"],
  ])("applies the field rules to %s", (field, value) => {
    const result = contactEnhancementFieldsSchema.safeParse({ [field]: value });
    expect(paths(result)).toEqual([field]);
  });

  it.each([...SERVER_MANAGED_FIELDS, "idempotency_key", "unknown"])(
    "rejects %s",
    (key) => {
      const result = contactEnhancementFieldsSchema.safeParse({
        name: "Ada",
        [key]: "x",
      });
      expect(result.error?.issues).toEqual([
        expect.objectContaining({ code: "unrecognized_keys", keys: [key] }),
      ]);
    },
  );
});

describe("contactSchema (canonical stored contact)", () => {
  it("accepts a canonical contact", () => {
    expect(contactSchema.parse(validStored)).toEqual(validStored);
    expect(
      contactSchema.safeParse({
        ...validStored,
        email: "",
        updated_at: "2026-12-22T10:00:00Z",
      }).success,
    ).toBe(true);
  });

  it("requires every field to be present", () => {
    for (const key of Object.keys(validStored)) {
      const { [key as keyof Contact]: _omitted, ...rest } = validStored;
      const result = contactSchema.safeParse(rest);
      expect(paths(result)).toContain(key);
    }
  });

  it.each([
    ["name", " Ada Lovelace"],
    ["email", "Ada@example.com"],
    ["email", " ada@example.com"],
    ["phone", "555 "],
    ["company", " AE"],
    ["notes", "x\n"],
  ])("rejects a non-normalized %s (%j)", (field, value) => {
    const result = contactSchema.safeParse({ ...validStored, [field]: value });
    expect(new Set(paths(result))).toEqual(new Set([field]));
    expect(messages(result)[0]).toMatch(/must be normalized$/);
  });

  it.each([
    ["contact_id", "38D770C6-ABF8-568E-B373-CBCBF84E226E"],
    ["contact_id", "not-a-uuid"],
    ["name", ""],
    ["name", "a".repeat(201)],
    ["email", "not-an-email"],
    ["email", emailOfLength(255)],
    ["phone", "1".repeat(51)],
    ["company", "c".repeat(201)],
    ["notes", "n".repeat(2001)],
    ["notes", "a\u0000b"],
    ["created_at", ""],
    ["created_at", "2026-12-20T09:30:00+01:00"],
    ["updated_at", "2026-12-20"],
    ["updated_at", " "],
  ])("rejects an invalid %s (%j)", (field, value) => {
    const result = contactSchema.safeParse({ ...validStored, [field]: value });
    expect(paths(result)).toContain(field);
  });

  it("enforces email or phone", () => {
    const result = contactSchema.safeParse({
      ...validStored,
      email: "",
      phone: "",
    });
    expect(messages(result)).toEqual(["Email or phone is required"]);
  });

  it("rejects record_version and other non-contact properties", () => {
    for (const key of ["record_version", "row_number"]) {
      const result = contactSchema.safeParse({ ...validStored, [key]: "x" });
      expect(result.error?.issues).toEqual([
        expect.objectContaining({ code: "unrecognized_keys", keys: [key] }),
      ]);
    }
  });
});
