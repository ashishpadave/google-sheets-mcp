import { describe, expect, it } from "vitest";
import {
  JOURNAL_STATUSES,
  type JournalStatus,
  type OperatorResolution,
  type TransitionResult,
  validateStatusTransition,
} from "../../src/domain/journal";

function resolutionFor(new_status: "SUCCEEDED" | "FAILED"): OperatorResolution {
  return {
    operator_id: "operator@example.org",
    resolved_at: "2026-12-22T11:00:00.000Z",
    previous_status: "UNRESOLVED",
    new_status,
    decision: new_status === "SUCCEEDED" ? "applied" : "not applied",
    reason: "Inspected the sheet row for the contact_id.",
    responsibility_accepted: true,
  };
}

const OK: TransitionResult = { ok: true };
const rejected = (reason: string) => ({ ok: false, reason });

const FROM: (JournalStatus | null)[] = [null, ...JOURNAL_STATUSES];

/** The permitted transitions from ADR-004, and whether each needs a resolution. */
const PERMITTED: [JournalStatus | null, JournalStatus, boolean][] = [
  [null, "PENDING", false],
  ["PENDING", "SUCCEEDED", false],
  ["PENDING", "FAILED", false],
  ["PENDING", "UNRESOLVED", false],
  ["UNRESOLVED", "SUCCEEDED", true],
  ["UNRESOLVED", "FAILED", true],
];

function isPermitted(from: JournalStatus | null, to: JournalStatus): boolean {
  return PERMITTED.some(([f, t]) => f === from && t === to);
}

const PROHIBITED = FROM.flatMap((from) =>
  JOURNAL_STATUSES.filter((to) => !isPermitted(from, to)).map(
    (to) => [from, to] as const,
  ),
);

describe("validateStatusTransition", () => {
  it("covers every from/to pair exactly once", () => {
    expect(PERMITTED.length + PROHIBITED.length).toBe(
      FROM.length * JOURNAL_STATUSES.length,
    );
  });

  describe("permitted transitions", () => {
    it.each(PERMITTED.filter(([, , needsResolution]) => !needsResolution))(
      "%s -> %s is accepted without a resolution",
      (from, to) => {
        expect(validateStatusTransition(from, to)).toEqual(OK);
      },
    );

    it.each(["SUCCEEDED", "FAILED"] as const)(
      "UNRESOLVED -> %s is accepted with a complete resolution record",
      (to) => {
        expect(
          validateStatusTransition("UNRESOLVED", to, resolutionFor(to)),
        ).toEqual(OK);
      },
    );
  });

  describe("prohibited transitions", () => {
    it.each(PROHIBITED)("%s -> %s is rejected", (from, to) => {
      const result = validateStatusTransition(from, to);
      expect(result.ok).toBe(false);
    });

    it.each(PROHIBITED)(
      "%s -> %s is rejected even with a resolution record",
      (from, to) => {
        for (const status of ["SUCCEEDED", "FAILED"] as const) {
          expect(
            validateStatusTransition(from, to, resolutionFor(status)).ok,
          ).toBe(false);
        }
      },
    );

    it.each(JOURNAL_STATUSES.filter((s) => s !== "PENDING"))(
      "a new entry cannot start as %s",
      (to) => {
        expect(validateStatusTransition(null, to)).toEqual(
          rejected("TRANSITION_NOT_PERMITTED"),
        );
      },
    );

    it.each(["SUCCEEDED", "FAILED"] as const)("%s is final", (from) => {
      for (const to of JOURNAL_STATUSES) {
        expect(validateStatusTransition(from, to)).toEqual(
          rejected("FINAL_STATUS"),
        );
        expect(
          validateStatusTransition(from, to, resolutionFor("SUCCEEDED")),
        ).toEqual(rejected("FINAL_STATUS"));
      }
    });

    it.each([
      ["PENDING", "PENDING"],
      ["UNRESOLVED", "PENDING"],
      ["UNRESOLVED", "UNRESOLVED"],
    ] as const)("%s -> %s is not permitted", (from, to) => {
      expect(validateStatusTransition(from, to)).toEqual(
        rejected("TRANSITION_NOT_PERMITTED"),
      );
    });
  });

  describe("UNRESOLVED requires an operator resolution", () => {
    it.each(["SUCCEEDED", "FAILED"] as const)(
      "UNRESOLVED -> %s without a resolution is rejected",
      (to) => {
        expect(validateStatusTransition("UNRESOLVED", to)).toEqual(
          rejected("RESOLUTION_REQUIRED"),
        );
        expect(validateStatusTransition("UNRESOLVED", to, null)).toEqual(
          rejected("RESOLUTION_REQUIRED"),
        );
      },
    );

    it.each([
      "operator_id",
      "resolved_at",
      "previous_status",
      "new_status",
      "decision",
      "reason",
      "responsibility_accepted",
    ])("rejects a resolution missing %s", (field) => {
      const incomplete: Record<string, unknown> = {
        ...resolutionFor("FAILED"),
      };
      delete incomplete[field];
      expect(
        validateStatusTransition("UNRESOLVED", "FAILED", incomplete),
      ).toEqual(rejected("RESOLUTION_INVALID"));
    });

    it("rejects a resolution without affirmative acceptance of responsibility", () => {
      expect(
        validateStatusTransition("UNRESOLVED", "FAILED", {
          ...resolutionFor("FAILED"),
          responsibility_accepted: false,
        }),
      ).toEqual(rejected("RESOLUTION_INVALID"));
    });

    it("rejects a resolution whose previous status is not UNRESOLVED", () => {
      expect(
        validateStatusTransition("UNRESOLVED", "FAILED", {
          ...resolutionFor("FAILED"),
          previous_status: "PENDING",
        }),
      ).toEqual(rejected("RESOLUTION_INVALID"));
    });

    it("rejects a resolution for a different final status", () => {
      expect(
        validateStatusTransition(
          "UNRESOLVED",
          "SUCCEEDED",
          resolutionFor("FAILED"),
        ),
      ).toEqual(rejected("RESOLUTION_STATUS_MISMATCH"));
      expect(
        validateStatusTransition(
          "UNRESOLVED",
          "FAILED",
          resolutionFor("SUCCEEDED"),
        ),
      ).toEqual(rejected("RESOLUTION_STATUS_MISMATCH"));
    });

    it("does not accept a reconciliation observation as a resolution", () => {
      const observation = {
        observed_at: "2026-12-22T10:30:00.000Z",
        contact_found: true,
        observed_record_version: "a".repeat(64),
        summary: "Row with the expected contact_id now present",
      };
      expect(
        validateStatusTransition("UNRESOLVED", "SUCCEEDED", observation),
      ).toEqual(rejected("RESOLUTION_INVALID"));
    });

    it.each([{}, "resolved", true, 1, []])(
      "rejects a non-record resolution %j",
      (value) => {
        expect(validateStatusTransition("UNRESOLVED", "FAILED", value)).toEqual(
          rejected("RESOLUTION_INVALID"),
        );
      },
    );
  });

  describe("coordinator transitions never carry a resolution", () => {
    it.each([
      [null, "PENDING"],
      ["PENDING", "SUCCEEDED"],
      ["PENDING", "FAILED"],
      ["PENDING", "UNRESOLVED"],
    ] as const)("%s -> %s with a resolution is rejected", (from, to) => {
      expect(
        validateStatusTransition(from, to, resolutionFor("SUCCEEDED")),
      ).toEqual(rejected("RESOLUTION_NOT_PERMITTED"));
      expect(validateStatusTransition(from, to, null)).toEqual(
        rejected("RESOLUTION_NOT_PERMITTED"),
      );
    });
  });

  it("does not modify the resolution it validates", () => {
    const record = resolutionFor("FAILED");
    const copy = structuredClone(record);
    validateStatusTransition("UNRESOLVED", "FAILED", record);
    expect(record).toEqual(copy);
  });
});
