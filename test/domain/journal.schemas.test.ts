import { describe, expect, it } from "vitest";
import type { z } from "zod";
import {
  type AddJournalEntry,
  addJournalEntrySchema,
  type EnhanceJournalEntry,
  enhanceJournalEntrySchema,
  JOURNAL_TEXT_LIMITS,
  journalEntrySchema,
  journalUuidSchema,
  type OperatorResolution,
  operatorResolutionSchema,
  type ReconciliationObservation,
  reconciliationObservationSchema,
  sha256HexSchema,
} from "../../src/domain/journal";

const HASH_A = "a".repeat(64);
const HASH_B = "0123456789abcdef".repeat(4);

/** Issue messages of a failed parse, or [] if it succeeded. */
function messages(result: z.ZodSafeParseResult<unknown>): string[] {
  return result.success ? [] : result.error.issues.map((i) => i.message);
}

/** Issue paths of a failed parse, as dotted strings. */
function paths(result: z.ZodSafeParseResult<unknown>): string[] {
  return result.success ? [] : result.error.issues.map((i) => i.path.join("."));
}

const observation: ReconciliationObservation = {
  observed_at: "2026-12-22T10:00:05.000Z",
  contact_found: false,
  observed_record_version: null,
  summary: "No row with the expected contact_id",
};

const resolution: OperatorResolution = {
  operator_id: "operator@example.org",
  resolved_at: "2026-12-22T11:00:00.000Z",
  previous_status: "UNRESOLVED",
  new_status: "FAILED",
  decision: "not applied",
  reason: "Re-read the sheet after 10 minutes.\nNo row with the contact_id.",
  responsibility_accepted: true,
};

const addEntry: AddJournalEntry = {
  operation_id: "1f0e2d3c-4b5a-4968-8776-655443322110",
  operation_type: "add",
  status: "PENDING",
  contact_id: "38d770c6-abf8-568e-b373-cbcbf84e226e",
  idempotency_key: "c3b6a0d4-6a8e-4f62-9c0e-1f2a3b4c5d6e",
  payload_hash: HASH_A,
  created_at: "2026-12-22T10:00:00.000Z",
  updated_at: "2026-12-22T10:00:00.000Z",
  attempt_count: 0,
  observations: [],
  resolution: null,
};

const enhanceEntry: EnhanceJournalEntry = {
  operation_id: "2a1b0c9d-8e7f-4a6b-9c5d-4e3f2a1b0c9d",
  operation_type: "enhance",
  status: "SUCCEEDED",
  contact_id: "38d770c6-abf8-568e-b373-cbcbf84e226e",
  payload_hash: HASH_A,
  expected_record_version: HASH_B,
  created_at: "2026-12-22T10:00:00.000Z",
  updated_at: "2026-12-22T10:00:01.000Z",
  attempt_count: 1,
  observations: [],
  resolution: null,
};

describe("journalUuidSchema and sha256HexSchema", () => {
  it("accept only lowercase canonical UUIDs", () => {
    expect(journalUuidSchema.safeParse(addEntry.operation_id).success).toBe(
      true,
    );
    expect(
      journalUuidSchema.safeParse(addEntry.operation_id.toUpperCase()).success,
    ).toBe(false);
    expect(
      journalUuidSchema.safeParse(` ${addEntry.operation_id}`).success,
    ).toBe(false);
    expect(journalUuidSchema.safeParse("not-a-uuid").success).toBe(false);
  });

  it("accepts 64 lowercase hexadecimal digits", () => {
    expect(sha256HexSchema.safeParse(HASH_A).success).toBe(true);
    expect(sha256HexSchema.safeParse(HASH_B).success).toBe(true);
  });

  it.each([
    ["empty", ""],
    ["63 digits", "a".repeat(63)],
    ["65 digits", "a".repeat(65)],
    ["uppercase", HASH_B.toUpperCase()],
    ["non-hex", `${"a".repeat(63)}g`],
    ["base64", "LCa0a2j/xo/5m0U8HTBBNBNCLXBkg7+g+YpeiGJm564="],
    ["0x prefix", `0x${"a".repeat(62)}`],
    ["surrounding space", ` ${"a".repeat(64)}`],
  ])("rejects %s", (_label, value) => {
    expect(messages(sha256HexSchema.safeParse(value))).toEqual([
      "Must be a SHA-256 digest of 64 lowercase hexadecimal digits",
    ]);
  });
});

describe("addJournalEntrySchema", () => {
  it("accepts a valid add entry", () => {
    expect(journalEntrySchema.parse(addEntry)).toEqual(addEntry);
    expect(addJournalEntrySchema.parse(addEntry)).toEqual(addEntry);
  });

  it("requires the idempotency key", () => {
    const { idempotency_key: _, ...withoutKey } = addEntry;
    expect(paths(journalEntrySchema.safeParse(withoutKey))).toEqual([
      "idempotency_key",
    ]);
  });

  it("rejects an expected enhancement fingerprint", () => {
    const result = journalEntrySchema.safeParse({
      ...addEntry,
      expected_record_version: HASH_B,
    });
    expect(result.success).toBe(false);
    expect(result.success ? [] : result.error.issues[0]?.code).toBe(
      "unrecognized_keys",
    );
  });

  it("rejects an idempotency key that is not a lowercase UUID", () => {
    for (const key of ["not-a-uuid", addEntry.idempotency_key.toUpperCase()]) {
      expect(
        paths(
          journalEntrySchema.safeParse({ ...addEntry, idempotency_key: key }),
        ),
      ).toEqual(["idempotency_key"]);
    }
  });
});

describe("enhanceJournalEntrySchema", () => {
  it("accepts a valid enhancement entry", () => {
    expect(journalEntrySchema.parse(enhanceEntry)).toEqual(enhanceEntry);
    expect(enhanceJournalEntrySchema.parse(enhanceEntry)).toEqual(enhanceEntry);
  });

  it("requires the expected post-write fingerprint", () => {
    const { expected_record_version: _, ...withoutFingerprint } = enhanceEntry;
    expect(paths(journalEntrySchema.safeParse(withoutFingerprint))).toEqual([
      "expected_record_version",
    ]);
  });

  it("rejects an add idempotency key", () => {
    const result = journalEntrySchema.safeParse({
      ...enhanceEntry,
      idempotency_key: addEntry.idempotency_key,
    });
    expect(result.success ? [] : result.error.issues[0]?.code).toBe(
      "unrecognized_keys",
    );
  });

  it("validates the expected fingerprint representation", () => {
    expect(
      paths(
        journalEntrySchema.safeParse({
          ...enhanceEntry,
          expected_record_version: HASH_B.toUpperCase(),
        }),
      ),
    ).toEqual(["expected_record_version"]);
  });
});

describe("journalEntrySchema common fields", () => {
  it("rejects an unknown operation type", () => {
    expect(
      journalEntrySchema.safeParse({ ...addEntry, operation_type: "delete" })
        .success,
    ).toBe(false);
  });

  it("rejects an unknown status", () => {
    expect(
      paths(journalEntrySchema.safeParse({ ...addEntry, status: "DONE" })),
    ).toEqual(["status"]);
  });

  it.each([
    ["operation_id", "not-a-uuid"],
    ["operation_id", addEntry.operation_id.toUpperCase()],
    ["contact_id", "not-a-uuid"],
    ["contact_id", addEntry.contact_id.toUpperCase()],
    ["payload_hash", "a".repeat(63)],
    ["payload_hash", HASH_A.toUpperCase()],
    ["created_at", "2026-12-22T10:00:00.000+01:00"],
    ["created_at", "2026-12-22"],
    ["updated_at", ""],
    ["updated_at", "yesterday"],
  ])("rejects %s %j", (field, value) => {
    expect(
      paths(journalEntrySchema.safeParse({ ...addEntry, [field]: value })),
    ).toContain(field);
  });

  it.each([0, 1, 7])("accepts attempt count %j", (attempt_count) => {
    expect(
      journalEntrySchema.safeParse({ ...addEntry, attempt_count }).success,
    ).toBe(true);
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "1", null])(
    "rejects attempt count %j",
    (attempt_count) => {
      expect(
        paths(journalEntrySchema.safeParse({ ...addEntry, attempt_count })),
      ).toEqual(["attempt_count"]);
    },
  );

  it("rejects an updated time before the created time", () => {
    expect(
      messages(
        journalEntrySchema.safeParse({
          ...addEntry,
          updated_at: "2026-12-22T09:59:59.999Z",
        }),
      ),
    ).toEqual(["Updated time must not be before created time"]);
  });

  it("compares timestamps by instant, not by text", () => {
    // "10:00:00Z" sorts after "10:00:00.000Z" as text but is the same instant.
    expect(
      journalEntrySchema.safeParse({
        ...addEntry,
        created_at: "2026-12-22T10:00:00Z",
        updated_at: "2026-12-22T10:00:00.000Z",
      }).success,
    ).toBe(true);
  });

  it.each(["name", "email", "phone", "company", "notes", "record_version"])(
    "rejects a contact value under %j",
    (field) => {
      const result = journalEntrySchema.safeParse({
        ...addEntry,
        [field]: "Ada Lovelace",
      });
      expect(result.success ? [] : result.error.issues[0]?.code).toBe(
        "unrecognized_keys",
      );
    },
  );

  it.each(["access_token", "credentials", "payload"])(
    "rejects an unknown key %j",
    (field) => {
      expect(
        journalEntrySchema.safeParse({ ...enhanceEntry, [field]: "x" }).success,
      ).toBe(false);
    },
  );
});

describe("reconciliationObservationSchema", () => {
  it("accepts an observation with and without a found contact", () => {
    expect(reconciliationObservationSchema.parse(observation)).toEqual(
      observation,
    );
    const found = {
      ...observation,
      contact_found: true,
      observed_record_version: HASH_B,
      summary: "Row found; record_version differs from expected",
    };
    expect(reconciliationObservationSchema.parse(found)).toEqual(found);
  });

  it("requires the record version exactly when the contact was found", () => {
    for (const value of [
      { ...observation, contact_found: true, observed_record_version: null },
      { ...observation, contact_found: false, observed_record_version: HASH_B },
    ]) {
      expect(paths(reconciliationObservationSchema.safeParse(value))).toEqual([
        "observed_record_version",
      ]);
    }
  });

  it.each([
    ["observed_at", "2026-12-22T10:00:05+00:00"],
    ["observed_record_version", "abc"],
    ["summary", ""],
    ["summary", "  padded  "],
    ["summary", "line\nbreak"],
    ["summary", "x".repeat(JOURNAL_TEXT_LIMITS.summary + 1)],
  ])("rejects %s %j", (field, value) => {
    expect(
      paths(
        reconciliationObservationSchema.safeParse({
          ...observation,
          [field]: value,
        }),
      ),
    ).toContain(field);
  });

  it("accepts a summary at the length limit", () => {
    expect(
      reconciliationObservationSchema.safeParse({
        ...observation,
        summary: "x".repeat(JOURNAL_TEXT_LIMITS.summary),
      }).success,
    ).toBe(true);
  });

  it("rejects contact values and resolution fields in an observation", () => {
    for (const extra of [
      { email: "ada@example.com" },
      { new_status: "SUCCEEDED" },
      { operator_id: "operator@example.org" },
    ]) {
      expect(
        reconciliationObservationSchema.safeParse({ ...observation, ...extra })
          .success,
      ).toBe(false);
    }
  });

  it("does not resolve an entry: an UNRESOLVED entry with observations has no resolution", () => {
    const entry = {
      ...addEntry,
      status: "UNRESOLVED",
      observations: [
        observation,
        {
          ...observation,
          observed_at: "2026-12-22T10:30:00.000Z",
          contact_found: true,
          observed_record_version: HASH_B,
          summary: "Row with the expected contact_id now present",
        },
      ],
    };
    const parsed = journalEntrySchema.parse(entry);
    expect(parsed.status).toBe("UNRESOLVED");
    expect(parsed.resolution).toBeNull();
  });

  it("is validated within an entry", () => {
    expect(
      paths(
        journalEntrySchema.safeParse({
          ...addEntry,
          observations: [{ ...observation, summary: "" }],
        }),
      ),
    ).toEqual(["observations.0.summary"]);
  });

  it("rejects an observation before the entry was created", () => {
    expect(
      paths(
        journalEntrySchema.safeParse({
          ...addEntry,
          observations: [
            { ...observation, observed_at: "2026-12-22T09:00:00.000Z" },
          ],
        }),
      ),
    ).toEqual(["observations.0.observed_at"]);
  });
});

describe("operatorResolutionSchema", () => {
  it("accepts a complete resolution record", () => {
    expect(operatorResolutionSchema.parse(resolution)).toEqual(resolution);
    expect(
      operatorResolutionSchema.parse({ ...resolution, new_status: "SUCCEEDED" })
        .new_status,
    ).toBe("SUCCEEDED");
  });

  it.each([
    "operator_id",
    "resolved_at",
    "previous_status",
    "new_status",
    "decision",
    "reason",
    "responsibility_accepted",
  ])("requires %s", (field) => {
    const incomplete: Record<string, unknown> = { ...resolution };
    delete incomplete[field];
    expect(paths(operatorResolutionSchema.safeParse(incomplete))).toEqual([
      field,
    ]);
  });

  it.each([false, "true", 1, null])(
    "requires explicit acceptance of responsibility, rejecting %j",
    (value) => {
      expect(
        messages(
          operatorResolutionSchema.safeParse({
            ...resolution,
            responsibility_accepted: value,
          }),
        ),
      ).toEqual(["Responsibility must be explicitly accepted"]);
    },
  );

  it.each(["PENDING", "SUCCEEDED", "FAILED"])(
    "rejects previous status %j",
    (previous_status) => {
      expect(
        messages(
          operatorResolutionSchema.safeParse({
            ...resolution,
            previous_status,
          }),
        ),
      ).toEqual(["Previous status must be UNRESOLVED"]);
    },
  );

  it.each(["PENDING", "UNRESOLVED", "succeeded"])(
    "rejects new status %j",
    (new_status) => {
      expect(
        messages(
          operatorResolutionSchema.safeParse({ ...resolution, new_status }),
        ),
      ).toEqual(["New status must be SUCCEEDED or FAILED"]);
    },
  );

  it.each([
    ["operator_id", ""],
    ["operator_id", "   "],
    ["operator_id", " operator"],
    ["operator_id", "op\nerator"],
    ["operator_id", "x".repeat(JOURNAL_TEXT_LIMITS.operator_id + 1)],
    ["decision", ""],
    ["decision", "app\u0007lied"],
    ["decision", "x".repeat(JOURNAL_TEXT_LIMITS.decision + 1)],
    ["reason", ""],
    ["reason", "\n"],
    ["reason", "bell\u0007"],
    ["reason", "x".repeat(JOURNAL_TEXT_LIMITS.reason + 1)],
    ["resolved_at", "2026-12-22 11:00:00"],
  ])("rejects %s %j", (field, value) => {
    expect(
      paths(
        operatorResolutionSchema.safeParse({ ...resolution, [field]: value }),
      ),
    ).toEqual([field]);
  });

  it("accepts text at the length limits and line breaks in the reason", () => {
    expect(
      operatorResolutionSchema.safeParse({
        ...resolution,
        operator_id: "x".repeat(JOURNAL_TEXT_LIMITS.operator_id),
        decision: "x".repeat(JOURNAL_TEXT_LIMITS.decision),
        reason: `a\r\n\tb${"x".repeat(JOURNAL_TEXT_LIMITS.reason - 5)}`,
      }).success,
    ).toBe(true);
  });

  it("rejects contact values in a resolution record", () => {
    expect(
      operatorResolutionSchema.safeParse({
        ...resolution,
        email: "ada@example.com",
      }).success,
    ).toBe(false);
  });
});

describe("journalEntrySchema resolution rules", () => {
  const unresolvedAdd = { ...addEntry, status: "UNRESOLVED" as const };

  it.each(["SUCCEEDED", "FAILED"] as const)(
    "accepts an operator-resolved %s entry",
    (status) => {
      const entry = {
        ...unresolvedAdd,
        status,
        updated_at: resolution.resolved_at,
        resolution: { ...resolution, new_status: status },
      };
      expect(journalEntrySchema.parse(entry)).toEqual(entry);
    },
  );

  it.each(["SUCCEEDED", "FAILED"] as const)(
    "accepts an automatically reached %s entry without a resolution",
    (status) => {
      expect(
        journalEntrySchema.safeParse({ ...addEntry, status }).success,
      ).toBe(true);
    },
  );

  it.each(["PENDING", "UNRESOLVED"] as const)(
    "rejects a resolution on a %s entry",
    (status) => {
      expect(
        messages(
          journalEntrySchema.safeParse({ ...addEntry, status, resolution }),
        ),
      ).toEqual([`A ${status} entry must not have a resolution`]);
    },
  );

  it("rejects a resolution whose new status differs from the entry status", () => {
    expect(
      paths(
        journalEntrySchema.safeParse({
          ...enhanceEntry,
          status: "SUCCEEDED",
          resolution: { ...resolution, new_status: "FAILED" },
        }),
      ),
    ).toEqual(["resolution.new_status"]);
  });

  it("rejects an incomplete resolution inside an entry", () => {
    const { responsibility_accepted: _, ...incomplete } = resolution;
    expect(
      paths(
        journalEntrySchema.safeParse({
          ...addEntry,
          status: "FAILED",
          resolution: incomplete,
        }),
      ),
    ).toEqual(["resolution.responsibility_accepted"]);
  });

  it("rejects a resolution before the entry was created", () => {
    expect(
      paths(
        journalEntrySchema.safeParse({
          ...addEntry,
          status: "FAILED",
          resolution: { ...resolution, resolved_at: "2026-12-21T00:00:00Z" },
        }),
      ),
    ).toEqual(["resolution.resolved_at"]);
  });

  it("requires the resolution key, null when absent", () => {
    const { resolution: _, ...withoutResolution } = addEntry;
    expect(paths(journalEntrySchema.safeParse(withoutResolution))).toEqual([
      "resolution",
    ]);
  });
});
