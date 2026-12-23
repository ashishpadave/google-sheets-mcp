/**
 * Guards the deployment contract in wrangler.jsonc (issue #52): the public
 * endpoint, the write coordinator's identity (ADR-004) and the absence of
 * configured values from the tracked file.
 */
import { describe, expect, it } from "vitest";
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

  it("holds no configured values, and keeps those set on the Worker", () => {
    expect(config).not.toHaveProperty("vars");
    // A named environment would be a separate Worker with its own journal.
    expect(config).not.toHaveProperty("env");
    expect(config["keep_vars"]).toBe(true);
  });
});
