import { describe, expect, it } from "vitest";
import {
  CONTACT_FIELD_LIMITS,
  characterLength,
  hasEmailOrPhone,
  hasProhibitedControlCharacters,
  hasProhibitedNotesControlCharacters,
} from "../../src/domain/contacts";

describe("CONTACT_FIELD_LIMITS", () => {
  it("matches the approved operational limits", () => {
    expect(CONTACT_FIELD_LIMITS).toEqual({
      name: { min: 1, max: 200 },
      email: { min: 1, max: 254 },
      phone: { min: 1, max: 50 },
      company: { min: 0, max: 200 },
      notes: { min: 0, max: 2000 },
    });
  });
});

describe("characterLength", () => {
  it("counts Unicode code points, not UTF-16 code units", () => {
    expect(characterLength("")).toBe(0);
    expect(characterLength("Ada")).toBe(3);
    expect(characterLength("Zoë")).toBe(3);
    expect("😀".length).toBe(2);
    expect(characterLength("😀")).toBe(1);
  });
});

describe("control characters", () => {
  const prohibitedEverywhere = [
    "\u0000",
    "\u0001",
    "\u0008",
    "\u000b",
    "\u000c",
    "\u001b",
    "\u001f",
    "\u007f",
    "\u0080",
    "\u0085",
    "\u009f",
  ];

  it.each(prohibitedEverywhere)(
    "rejects U+%s in single-line fields and notes",
    (char) => {
      expect(hasProhibitedControlCharacters(`a${char}b`)).toBe(true);
      expect(hasProhibitedNotesControlCharacters(`a${char}b`)).toBe(true);
    },
  );

  it("rejects tab, line feed and carriage return in single-line fields only", () => {
    for (const char of ["\t", "\n", "\r"]) {
      expect(hasProhibitedControlCharacters(`a${char}b`)).toBe(true);
      expect(hasProhibitedNotesControlCharacters(`a${char}b`)).toBe(false);
    }
  });

  it("accepts ordinary text, including non-ASCII letters and symbols", () => {
    for (const value of [
      "Ada Lovelace",
      "Zoë Ångström",
      "😀",
      "+44 (0)20",
      "\u00a0",
    ]) {
      expect(hasProhibitedControlCharacters(value)).toBe(false);
      expect(hasProhibitedNotesControlCharacters(value)).toBe(false);
    }
  });
});

describe("hasEmailOrPhone", () => {
  it("requires a non-blank email or phone", () => {
    expect(hasEmailOrPhone({ email: "a@example.com", phone: "" })).toBe(true);
    expect(hasEmailOrPhone({ email: "", phone: "555" })).toBe(true);
    expect(hasEmailOrPhone({ email: "a@example.com", phone: "555" })).toBe(
      true,
    );
    expect(hasEmailOrPhone({ email: "", phone: "" })).toBe(false);
  });
});
