/**
 * Guards the deployment contract in wrangler.jsonc (issue #52): the public
 * endpoint, the write coordinator's identity (ADR-004) and the absence of
 * configured values from the tracked file.
 */
import { describe, expect, it } from "vitest";
import { loadOperators } from "../src/application/journal-admin/authentication";
import { writeCoordinatorName } from "../src/coordinator/identity";
import wranglerJsonc from "../wrangler.jsonc?raw";

// The file uses whole-line comments only; anything else fails to parse here.
const config = JSON.parse(wranglerJsonc.replace(/^\s*\/\/.*$/gm, "")) as Record<
  string,
  unknown
>;

describe("wrangler.jsonc", () => {
  it("publishes on workers.dev only", () => {
    expect(config).toMatchObject({ workers_dev: true, preview_urls: false });
    expect(config).not.toHaveProperty("route");
    expect(config).not.toHaveProperty("routes");
  });

  it("keeps the write coordinator's identity and migration history", () => {
    // Changing any of these can orphan the write journal. It needs a planned
    // migration (ADR-004), not an update to this test.
    expect(config["name"]).toBe("google-sheets-crm-mcp");
    expect(config["durable_objects"]).toEqual({
      bindings: [{ name: "WRITE_COORDINATOR", class_name: "WriteCoordinator" }],
    });
    expect(config["migrations"]).toEqual([
      { tag: "v1", new_sqlite_classes: ["WriteCoordinator"] },
    ]);
    expect(
      writeCoordinatorName({
        spreadsheetId: "sheet-id",
        sheetName: "Contacts",
      }),
    ).toBe('["sheet-id","Contacts"]');
  });

  it("holds only the operator list, and keeps values set on the Worker", async () => {
    // ADR-006: enrolment is tracked, so that it is reviewed. The variable must
    // stay even when empty, because keep_vars would keep the deployed list.
    const vars = config["vars"] as { JOURNAL_OPERATORS: unknown[] };
    expect(Object.keys(vars)).toEqual(["JOURNAL_OPERATORS"]);
    // The Worker's own check: one invalid item would disable every operator.
    expect(vars.JOURNAL_OPERATORS).toBeInstanceOf(Array);
    if (vars.JOURNAL_OPERATORS.length > 0) {
      expect(await loadOperators(vars.JOURNAL_OPERATORS)).not.toBeNull();
    }
    // A named environment would be a separate Worker with its own journal.
    expect(config).not.toHaveProperty("env");
    expect(config["keep_vars"]).toBe(true);
  });
});
