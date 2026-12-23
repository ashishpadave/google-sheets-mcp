import { describe, expect, it } from "vitest";
import type { z } from "zod";
import {
  enhanceContactInputSchema,
  recordVersionSchema,
  SERVER_MANAGED_FIELDS,
} from "../../src/domain/contacts";

const CONTACT_ID = "38d770c6-abf8-568e-b373-cbcbf84e226e";
const RECORD_VERSION = "a".repeat(64);

const valid = {
  contact_id: CONTACT_ID,
  expected_record_version: RECORD_VERSION,
  fill_fields: { phone: "+44 20 7946 0000" },
  confirm: true,
};

/** Issue messages of a failed parse, or [] if it succeeded. */
function messages(result: z.ZodSafeParseResult<unknown>): string[] {
  return result.success ? [] : result.error.issues.map((i) => i.message);
}

/** Issue paths of a failed parse, as dotted strings. */
function paths(result: z.ZodSafeParseResult<unknown>): string[] {
  return result.success ? [] : result.error.issues.map((i) => i.path.join("."));
}

describe("recordVersionSchema", () => {
  it("accepts 64 lowercase hex digits unchanged", () => {
    const value = "0123456789abcdef".repeat(4);
    expect(recordVersionSchema.parse(value)).toBe(value);
  });

  it.each([
    "",
    "a".repeat(63),
    "a".repeat(65),
    "A".repeat(64),
    ` ${"a".repeat(64)}`,
    `${"a".repeat(64)} `,
    "g".repeat(64),
  ])("rejects %j rather than transforming it", (value) => {
    expect(recordVersionSchema.safeParse(value).success).toBe(false);
  });
});

describe("enhanceContactInputSchema", () => {
  it("accepts fill_fields only and returns normalized values", () => {
    expect(
      enhanceContactInputSchema.parse({
        ...valid,
        fill_fields: { email: "  Ada@Example.COM ", company: " Engines " },
      }),
    ).toEqual({
      contact_id: CONTACT_ID,
      expected_record_version: RECORD_VERSION,
      fill_fields: { email: "ada@example.com", company: "Engines" },
      confirm: true,
    });
  });

  it("accepts replace_fields only", () => {
    const { fill_fields: _, ...rest } = valid;
    expect(
      enhanceContactInputSchema.parse({
        ...rest,
        replace_fields: { name: " Augusta Ada King " },
      }),
    ).toEqual({ ...rest, replace_fields: { name: "Augusta Ada King" } });
  });

  it("accepts both collections for different fields", () => {
    expect(
      enhanceContactInputSchema.safeParse({
        ...valid,
        replace_fields: { company: "Engines" },
      }).success,
    ).toBe(true);
  });

  it("preserves contact_id and expected_record_version exactly", () => {
    const parsed = enhanceContactInputSchema.parse(valid);
    expect(parsed.contact_id).toBe(CONTACT_ID);
    expect(parsed.expected_record_version).toBe(RECORD_VERSION);
  });

  it.each(["contact_id", "expected_record_version", "confirm"])(
    "requires %s",
    (key) => {
      const input: Record<string, unknown> = { ...valid };
      delete input[key];
      const result = enhanceContactInputSchema.safeParse(input);
      expect(result.success).toBe(false);
      expect(paths(result)).toContain(key);
    },
  );

  it.each([false, "true", 1, null])("rejects confirm %j", (confirm) => {
    const result = enhanceContactInputSchema.safeParse({ ...valid, confirm });
    expect(messages(result)).toEqual(["Confirmation must be true"]);
  });

  it("requires fill_fields or replace_fields", () => {
    const { fill_fields: _, ...rest } = valid;
    const result = enhanceContactInputSchema.safeParse(rest);
    expect(messages(result)).toEqual([
      "fill_fields or replace_fields is required",
    ]);
  });

  it.each(["fill_fields", "replace_fields"])("rejects an empty %s", (key) => {
    const result = enhanceContactInputSchema.safeParse({ ...valid, [key]: {} });
    expect(messages(result)).toContain(
      "At least one contact field is required",
    );
  });

  it("rejects a field requested in both collections", () => {
    const result = enhanceContactInputSchema.safeParse({
      ...valid,
      fill_fields: { phone: "+1 555 0100", notes: "x" },
      replace_fields: { phone: "+1 555 0199", email: "ada@example.com" },
    });
    expect(messages(result)).toEqual([
      "Phone must not be in both fill_fields and replace_fields",
    ]);
    expect(paths(result)).toEqual(["replace_fields.phone"]);
  });

  it("rejects a conflict even when both values are equal", () => {
    const result = enhanceContactInputSchema.safeParse({
      ...valid,
      fill_fields: { company: "Engines" },
      replace_fields: { company: " Engines " },
    });
    expect(result.success).toBe(false);
  });

  it("rejects unknown top-level keys", () => {
    const result = enhanceContactInputSchema.safeParse({
      ...valid,
      overwrite: true,
    });
    expect(result.success).toBe(false);
  });

  it.each([...SERVER_MANAGED_FIELDS, "row"])(
    "rejects %s in fill_fields and replace_fields",
    (field) => {
      for (const key of ["fill_fields", "replace_fields"]) {
        const result = enhanceContactInputSchema.safeParse({
          ...valid,
          fill_fields: undefined,
          [key]: { notes: "x", [field]: "value" },
        });
        expect(result.success).toBe(false);
      }
    },
  );

  it.each([
    ["contact_id", "not-a-uuid"],
    ["contact_id", CONTACT_ID.toUpperCase()],
    ["expected_record_version", "2026-12-20T09:30:00.000Z"],
    ["expected_record_version", RECORD_VERSION.toUpperCase()],
  ])("rejects %s %j", (key, value) => {
    const result = enhanceContactInputSchema.safeParse({
      ...valid,
      [key]: value,
    });
    expect(paths(result)).toContain(key);
  });

  it.each([
    ["email", "not-an-email"],
    ["email", "   "],
    ["name", ""],
    ["phone", "1".repeat(51)],
    ["company", "Bad\u0007Co"],
    ["notes", "n".repeat(2001)],
  ])("rejects invalid %s value %j", (field, value) => {
    for (const key of ["fill_fields", "replace_fields"]) {
      const result = enhanceContactInputSchema.safeParse({
        ...valid,
        fill_fields: undefined,
        [key]: { [field]: value },
      });
      expect(paths(result)).toContain(`${key}.${field}`);
    }
  });

  it.each([
    ["fill_fields", "not an object"],
    ["replace_fields", ["name"]],
    ["fill_fields", { name: 42 }],
  ])("rejects a malformed %s", (key, value) => {
    expect(
      enhanceContactInputSchema.safeParse({ ...valid, [key]: value }).success,
    ).toBe(false);
  });
});
