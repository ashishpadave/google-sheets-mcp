import { describe, expect, it } from "vitest";
import {
  ADD_PAYLOAD_HASH_FIELDS,
  canonicalAddPayload,
  hashAddPayload,
} from "../../src/domain/journal";
import { testContact } from "../helpers/sheets";

describe("add payload hash", () => {
  it("serializes exactly the worksheet columns, in order", () => {
    const contact = testContact(1);

    expect(Object.keys(JSON.parse(canonicalAddPayload(contact)))).toEqual([
      ...ADD_PAYLOAD_HASH_FIELDS,
    ]);
  });

  it("ignores property order and extra properties", async () => {
    const contact = testContact(1);
    const reordered = Object.fromEntries(
      Object.entries(contact).reverse(),
    ) as typeof contact;

    expect(await hashAddPayload(reordered)).toBe(await hashAddPayload(contact));
    expect(
      await hashAddPayload({
        ...contact,
        record_version: "x",
      } as typeof contact),
    ).toBe(await hashAddPayload(contact));
  });

  it("is a known SHA-256 digest of the canonical serialization", async () => {
    const contact = testContact(1);
    const bytes = new TextEncoder().encode(canonicalAddPayload(contact));
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    const expected = Array.from(digest, (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("");

    expect(await hashAddPayload(contact)).toBe(expected);
    expect(expected).toMatch(/^[0-9a-f]{64}$/);
  });

  it.each(ADD_PAYLOAD_HASH_FIELDS)("changes when %s changes", async (field) => {
    const contact = testContact(1, { updated_at: "2026-12-02T10:00:00.000Z" });
    const changed = {
      ...contact,
      [field]:
        field === "contact_id"
          ? testContact(2).contact_id
          : field.endsWith("_at")
            ? "2026-12-03T10:00:00.000Z"
            : `${contact[field]}x`,
    };

    expect(await hashAddPayload(changed)).not.toBe(
      await hashAddPayload(contact),
    );
  });
});
