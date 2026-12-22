import { describe, expect, it } from "vitest";
import {
  normalizeCompany,
  normalizeContactFields,
  normalizeEmail,
  normalizeEmailForComparison,
  normalizeName,
  normalizeNotes,
  normalizePhone,
} from "../../src/domain/contacts";

const SAMPLES = [
  "",
  "   ",
  "Ada Lovelace",
  "  Ada   Lovelace  ",
  "\t\n Ada \r\n",
  "\u00a0Zoë Ångström\u00a0",
  "e\u0301clair",
  "Ada.Lovelace+CRM@Example.COM",
  " +44 (0)20 7946-0000 ext. 12 ",
  "Line one\n\nLine two",
  "😀 Emoji Co.",
];

const NORMALIZERS = {
  normalizeName,
  normalizeEmail,
  normalizePhone,
  normalizeCompany,
  normalizeNotes,
  normalizeEmailForComparison,
};

describe("field normalization", () => {
  it("trims surrounding whitespace, including tabs, line breaks and no-break spaces", () => {
    expect(normalizeName("  \t Ada Lovelace \n")).toBe("Ada Lovelace");
    expect(normalizeName("\u00a0Ada\u00a0")).toBe("Ada");
    expect(normalizePhone("  555 0100 ")).toBe("555 0100");
    expect(normalizeCompany("  Analytical Engines Ltd  ")).toBe(
      "Analytical Engines Ltd",
    );
    expect(normalizeNotes("\n  Prefers email.  \n")).toBe("Prefers email.");
  });

  it("preserves internal whitespace", () => {
    expect(normalizeName("  Ada   Lovelace  ")).toBe("Ada   Lovelace");
    expect(normalizeCompany(" A  B ")).toBe("A  B");
    expect(normalizeNotes(" Line one\n\n  Line two ")).toBe(
      "Line one\n\n  Line two",
    );
  });

  it("trims and lowercases email", () => {
    expect(normalizeEmail("  Ada.Lovelace+CRM@Example.COM ")).toBe(
      "ada.lovelace+crm@example.com",
    );
  });

  it("does not reformat phone numbers", () => {
    expect(normalizePhone(" +44 (0)20 7946-0000 ext. 12 ")).toBe(
      "+44 (0)20 7946-0000 ext. 12",
    );
    expect(normalizePhone("555.0100")).toBe("555.0100");
  });

  it("does not transliterate, case-fold or Unicode-normalize names and companies", () => {
    expect(normalizeName(" Zoë Ångström ")).toBe("Zoë Ångström");
    expect(normalizeName("ADA lovelace")).toBe("ADA lovelace");
    // A decomposed "é" stays decomposed (no NFC normalization).
    expect(normalizeName("e\u0301clair")).toBe("e\u0301clair");
    expect(normalizeCompany(" Müller & Söhne GmbH ")).toBe(
      "Müller & Söhne GmbH",
    );
  });

  it("turns a whitespace-only value into blank", () => {
    for (const normalize of Object.values(NORMALIZERS)) {
      expect(normalize(" \t\n ")).toBe("");
    }
  });

  it.each(Object.entries(NORMALIZERS))(
    "%s is deterministic and idempotent",
    (_name, normalize) => {
      for (const sample of SAMPLES) {
        const once = normalize(sample);
        expect(normalize(sample)).toBe(once);
        expect(normalize(once)).toBe(once);
      }
    },
  );
});

describe("normalizeContactFields", () => {
  it("normalizes every field", () => {
    expect(
      normalizeContactFields({
        name: "  Ada Lovelace ",
        email: " ADA@Example.com ",
        phone: " +44 20 7946 0000 ",
        company: " Analytical Engines Ltd ",
        notes: " Prefers email. ",
      }),
    ).toEqual({
      name: "Ada Lovelace",
      email: "ada@example.com",
      phone: "+44 20 7946 0000",
      company: "Analytical Engines Ltd",
      notes: "Prefers email.",
    });
  });

  it("turns absent and blank optional fields into blank strings", () => {
    expect(normalizeContactFields({ name: "Ada", email: "   " })).toEqual({
      name: "Ada",
      email: "",
      phone: "",
      company: "",
      notes: "",
    });
    expect(
      normalizeContactFields({
        name: "Ada",
        email: undefined,
        phone: undefined,
        company: undefined,
        notes: undefined,
      }),
    ).toEqual({ name: "Ada", email: "", phone: "", company: "", notes: "" });
  });

  it("is idempotent", () => {
    const once = normalizeContactFields({
      name: " Ada ",
      email: " A@B.COM",
      phone: " 1 ",
      company: "",
      notes: " x\ny ",
    });
    expect(normalizeContactFields(once)).toEqual(once);
  });
});

describe("normalizeEmailForComparison", () => {
  it("trims and compares case-insensitively", () => {
    expect(normalizeEmailForComparison("  Ada@Example.COM ")).toBe(
      normalizeEmailForComparison("ada@example.com"),
    );
  });

  it("keeps dots", () => {
    expect(normalizeEmailForComparison("Ada.Lovelace@example.com")).toBe(
      "ada.lovelace@example.com",
    );
    expect(normalizeEmailForComparison("ada.lovelace@example.com")).not.toBe(
      normalizeEmailForComparison("adalovelace@example.com"),
    );
  });

  it("keeps plus-addressing suffixes", () => {
    expect(normalizeEmailForComparison("ada+crm@example.com")).toBe(
      "ada+crm@example.com",
    );
    expect(normalizeEmailForComparison("ada+crm@example.com")).not.toBe(
      normalizeEmailForComparison("ada@example.com"),
    );
  });

  it("applies no provider-specific rules", () => {
    expect(normalizeEmailForComparison("a.d.a+x@gmail.com")).toBe(
      "a.d.a+x@gmail.com",
    );
    expect(normalizeEmailForComparison("ada@googlemail.com")).not.toBe(
      normalizeEmailForComparison("ada@gmail.com"),
    );
  });
});
