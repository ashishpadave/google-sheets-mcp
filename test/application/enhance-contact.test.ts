import { describe, expect, it } from "vitest";
import {
  type EnhancementPlanResult,
  planEnhancement,
} from "../../src/application/contacts/enhance-contact";
import {
  type Contact,
  canonicalRecordVersionInput,
  type EnhanceContactInput,
  enhanceContactInputSchema,
  generateRecordVersion,
} from "../../src/domain/contacts";

const UPDATED_AT = "2026-12-23T10:00:00.000Z";

const current: Contact = {
  contact_id: "38d770c6-abf8-568e-b373-cbcbf84e226e",
  name: "Ada Lovelace",
  email: "ada@example.com",
  phone: "",
  company: "Analytical Engines Ltd",
  notes: "",
  created_at: "2026-12-20T09:30:00.000Z",
  updated_at: "",
};

/** Parse raw tool input the way the boundary will. */
async function input(
  changes: Partial<Pick<EnhanceContactInput, "fill_fields" | "replace_fields">>,
  contact: Contact = current,
): Promise<EnhanceContactInput> {
  return enhanceContactInputSchema.parse({
    contact_id: contact.contact_id,
    expected_record_version: await generateRecordVersion(contact),
    confirm: true,
    ...changes,
  });
}

function planOf(result: EnhancementPlanResult) {
  if (!result.ok) {
    throw new Error(`Expected a plan, got ${result.code}`);
  }
  return result.plan;
}

describe("planEnhancement: fill_fields", () => {
  it("fills blank fields only", async () => {
    const plan = planOf(
      await planEnhancement(
        await input({
          fill_fields: { phone: " +44 20 7946 0000 ", notes: "Hi" },
        }),
        current,
        UPDATED_AT,
      ),
    );
    expect(plan.changed_fields).toEqual(["phone", "notes"]);
    expect(plan.contact).toEqual({
      ...current,
      phone: "+44 20 7946 0000",
      notes: "Hi",
      updated_at: UPDATED_AT,
    });
  });

  it("never overwrites a populated field", async () => {
    const result = await planEnhancement(
      await input({
        fill_fields: { company: "Other Co", name: "Someone Else", phone: "1" },
      }),
      current,
      UPDATED_AT,
    );
    expect(result).toEqual({
      ok: false,
      code: "FILL_TARGET_POPULATED",
      fields: ["name", "company"],
    });
  });

  it("treats a fill equal to the populated value as no change", async () => {
    const plan = planOf(
      await planEnhancement(
        await input({
          fill_fields: { email: " ADA@example.com ", phone: "+1 555 0100" },
        }),
        current,
        UPDATED_AT,
      ),
    );
    expect(plan.changed_fields).toEqual(["phone"]);
    expect(plan.contact.email).toBe(current.email);
  });
});

describe("planEnhancement: replace_fields", () => {
  it("changes only the selected fields", async () => {
    const plan = planOf(
      await planEnhancement(
        await input({ replace_fields: { company: "Engines Ltd" } }),
        current,
        UPDATED_AT,
      ),
    );
    expect(plan.changed_fields).toEqual(["company"]);
    expect(plan.contact).toEqual({
      ...current,
      company: "Engines Ltd",
      updated_at: UPDATED_AT,
    });
  });

  it("rejects the whole request when a target is blank", async () => {
    const result = await planEnhancement(
      await input({
        replace_fields: { notes: "n", company: "Engines Ltd", phone: "1" },
      }),
      current,
      UPDATED_AT,
    );
    expect(result).toEqual({
      ok: false,
      code: "REPLACE_TARGET_BLANK",
      fields: ["phone", "notes"],
    });
  });

  it("rejects a blank target even when a fill is valid", async () => {
    const result = await planEnhancement(
      await input({
        fill_fields: { phone: "1" },
        replace_fields: { notes: "n" },
      }),
      current,
      UPDATED_AT,
    );
    expect(result).toEqual({
      ok: false,
      code: "REPLACE_TARGET_BLANK",
      fields: ["notes"],
    });
  });

  it("ignores a replacement equal to the current value", async () => {
    const plan = planOf(
      await planEnhancement(
        await input({
          replace_fields: {
            name: "Ada Lovelace",
            email: "lovelace@example.com",
          },
        }),
        current,
        UPDATED_AT,
      ),
    );
    expect(plan.changed_fields).toEqual(["email"]);
  });

  it("combines fills and replacements in worksheet order", async () => {
    const plan = planOf(
      await planEnhancement(
        await input({
          fill_fields: { notes: "n", phone: "+1 555 0100" },
          replace_fields: { company: "C", name: "Augusta Ada King" },
        }),
        current,
        UPDATED_AT,
      ),
    );
    expect(plan.changed_fields).toEqual(["name", "phone", "company", "notes"]);
  });
});

describe("planEnhancement: rejections", () => {
  it("rejects a request with no effective changes", async () => {
    const result = await planEnhancement(
      await input({
        fill_fields: { email: "ada@example.com" },
        replace_fields: { company: "Analytical Engines Ltd" },
      }),
      current,
      UPDATED_AT,
    );
    expect(result).toEqual({ ok: false, code: "NO_EFFECTIVE_CHANGES" });
  });

  it("reports a populated fill target before a blank replacement target", async () => {
    const result = await planEnhancement(
      await input({
        fill_fields: { name: "Someone Else" },
        replace_fields: { notes: "n" },
      }),
      current,
      UPDATED_AT,
    );
    expect(result).toEqual({
      ok: false,
      code: "FILL_TARGET_POPULATED",
      fields: ["name"],
    });
  });

  it("reports a populated fill target before no-change", async () => {
    const result = await planEnhancement(
      await input({ fill_fields: { name: "Someone Else" } }),
      current,
      UPDATED_AT,
    );
    expect(result.ok || result.code).toBe("FILL_TARGET_POPULATED");
  });

  it("rejects a field in both collections rather than choosing one", async () => {
    // Bypasses the schema, which already rejects this input.
    const raw: EnhanceContactInput = {
      ...(await input({ fill_fields: { phone: "1" } })),
      replace_fields: { phone: "2" },
    };
    await expect(planEnhancement(raw, current, UPDATED_AT)).rejects.toThrow(
      TypeError,
    );
  });

  it("throws when the current contact is not the target", async () => {
    const other = {
      ...current,
      contact_id: "11111111-1111-4111-8111-111111111111",
    };
    await expect(
      planEnhancement(
        await input({ fill_fields: { phone: "1" } }),
        other,
        UPDATED_AT,
      ),
    ).rejects.toThrow(TypeError);
  });

  it.each(["", "2026-12-23", "2026-12-23T10:00:00+01:00"])(
    "throws for updatedAt %j",
    async (updatedAt) => {
      await expect(
        planEnhancement(
          await input({ fill_fields: { phone: "1" } }),
          current,
          updatedAt,
        ),
      ).rejects.toThrow(TypeError);
    },
  );
});

describe("planEnhancement: fingerprints", () => {
  it("preserves expected_record_version exactly, even when stale", async () => {
    const stale = "f".repeat(64);
    const plan = planOf(
      await planEnhancement(
        {
          ...(await input({ fill_fields: { phone: "1" } })),
          expected_record_version: stale,
        },
        current,
        UPDATED_AT,
      ),
    );
    expect(plan.contact_id).toBe(current.contact_id);
    expect(plan.expected_record_version).toBe(stale);
  });

  it("carries the preview fingerprint for the coordinator to compare", async () => {
    const plan = planOf(
      await planEnhancement(
        await input({ fill_fields: { phone: "1" } }),
        current,
        UPDATED_AT,
      ),
    );
    expect(plan.expected_record_version).toBe(
      await generateRecordVersion(current),
    );
  });

  it("computes the post-write fingerprint with the canonical algorithm and new updated_at", async () => {
    const plan = planOf(
      await planEnhancement(
        await input({ fill_fields: { phone: "+1 555 0100" } }),
        current,
        UPDATED_AT,
      ),
    );
    const expected: Contact = {
      ...current,
      phone: "+1 555 0100",
      updated_at: UPDATED_AT,
    };
    expect(plan.post_write_record_version).toBe(
      await generateRecordVersion(expected),
    );
    expect(canonicalRecordVersionInput(plan.contact)).toBe(
      canonicalRecordVersionInput(expected),
    );
    expect(plan.post_write_record_version).not.toBe(
      await generateRecordVersion({
        ...expected,
        updated_at: current.updated_at,
      }),
    );
  });

  it("replaces a previous updated_at and keeps created_at", async () => {
    const modified = { ...current, updated_at: "2026-12-21T08:00:00.000Z" };
    const plan = planOf(
      await planEnhancement(
        await input({ fill_fields: { phone: "1" } }, modified),
        modified,
        UPDATED_AT,
      ),
    );
    expect(plan.contact.updated_at).toBe(UPDATED_AT);
    expect(plan.contact.created_at).toBe(current.created_at);
  });

  it("is deterministic", async () => {
    const request = await input({ fill_fields: { phone: "1" } });
    expect(await planEnhancement(request, current, UPDATED_AT)).toEqual(
      await planEnhancement(request, current, UPDATED_AT),
    );
  });

  it("does not modify the current contact", async () => {
    const before = structuredClone(current);
    await planEnhancement(
      await input({ replace_fields: { name: "X" } }),
      current,
      UPDATED_AT,
    );
    expect(current).toEqual(before);
  });
});
