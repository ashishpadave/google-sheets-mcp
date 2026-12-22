import { describe, expect, it } from "vitest";
import {
  CONTACT_ID_NAMESPACE,
  contactIdSchema,
  deriveContactId,
} from "../../src/domain/contacts";

// Expected IDs were computed independently of the code under test, with
// Node.js crypto (SHA-1 over namespace bytes + UTF-8 name, RFC 9562 section
// 5.5). The same helper reproduces RFC 9562's UUID v5 test vector. Fixed
// values prove that IDs are stable across executions and deployments.
const KEY_A = "c3b6a0d4-6a8e-4f62-9c0e-1f2a3b4c5d6e";
const ID_A = "38d770c6-abf8-568e-b373-cbcbf84e226e";
const KEY_B = "5f0e9a2b-7c41-4d3e-8a6b-2c9d1e0f3a47";
const ID_B = "527a273a-adc4-513b-a750-dbb90f599737";

describe("CONTACT_ID_NAMESPACE", () => {
  it("is the fixed, documented application namespace", () => {
    expect(CONTACT_ID_NAMESPACE).toBe("9b2ded98-2489-4f9a-93de-83818c7a0a9f");
  });
});

describe("deriveContactId", () => {
  it("derives the expected UUID v5 for known keys", () => {
    expect(deriveContactId(KEY_A)).toBe(ID_A);
    expect(deriveContactId(KEY_B)).toBe(ID_B);
  });

  it("gives identical IDs for identical keys", () => {
    expect(deriveContactId(KEY_A)).toBe(deriveContactId(KEY_A));
  });

  it("gives different IDs for different keys", () => {
    expect(deriveContactId(KEY_A)).not.toBe(deriveContactId(KEY_B));
  });

  it("treats the same UUID in any letter case, with surrounding whitespace, as the same key", () => {
    expect(deriveContactId(KEY_A.toUpperCase())).toBe(ID_A);
    expect(deriveContactId(` ${KEY_A}\n`)).toBe(ID_A);
  });

  it("returns a lowercase version-5, RFC 9562 variant UUID", () => {
    const id = deriveContactId(KEY_A);
    expect(contactIdSchema.safeParse(id).success).toBe(true);
    expect(id[14]).toBe("5");
    expect("89ab").toContain(id[19]);
  });

  it("is not random: many derivations of one key agree", () => {
    const ids = new Set(
      Array.from({ length: 50 }, () => deriveContactId(KEY_B)),
    );
    expect([...ids]).toEqual([ID_B]);
  });

  it.each([
    "",
    "not-a-uuid",
    "c3b6a0d46a8e4f629c0e1f2a3b4c5d6e",
    "c3b6a0d4-6a8e-4f62-9c0e-1f2a3b4c5d6",
    "c3b6a0d4-6a8e-4f62-cc0e-1f2a3b4c5d6e",
    "{c3b6a0d4-6a8e-4f62-9c0e-1f2a3b4c5d6e}",
  ])("rejects an invalid key: %j", (key) => {
    expect(() => deriveContactId(key)).toThrow(TypeError);
  });
});
