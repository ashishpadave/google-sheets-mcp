/**
 * The journal administration entrypoint (ADR-006) in local workerd. The real
 * remote binding is proven separately, by scripts/prove-journal-access.mjs.
 */
import { createExecutionContext, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import adminConfigText from "../../admin/wrangler.test-worker.jsonc?raw";
import {
  getWriteCoordinator,
  writeCoordinatorName,
} from "../../src/coordinator/identity";
import { JournalAdmin } from "../../src/coordinator/journal-admin";
import * as worker from "../../src/index";
import { TEST_SHEET_NAME, TEST_SPREADSHEET_ID } from "../helpers/sheets";
import { authorizedWorkerFetch } from "../helpers/worker";

const LOCATION = {
  spreadsheetId: TEST_SPREADSHEET_ID,
  sheetName: TEST_SHEET_NAME,
};

function admin(overrides: Partial<Env>): JournalAdmin {
  return new JournalAdmin(createExecutionContext(), { ...env, ...overrides });
}

function objectId(location: typeof LOCATION): string {
  return env.WRITE_COORDINATOR.idFromName(
    writeCoordinatorName(location),
  ).toString();
}

describe("JournalAdmin.target", () => {
  it("returns the coordinator's own ID without needing any secret", async () => {
    const result = await admin({
      GOOGLE_SPREADSHEET_ID: LOCATION.spreadsheetId,
      GOOGLE_SHEET_NAME: LOCATION.sheetName,
      GOOGLE_SERVICE_ACCOUNT_JSON: "",
      MCP_BEARER_TOKEN: "",
    }).target();

    expect(result).toEqual({ ok: true, target: objectId(LOCATION) });
  });

  it("differs for another worksheet and leaves storage empty", async () => {
    const other = { ...LOCATION, sheetName: `Other ${crypto.randomUUID()}` };
    const result = await admin({
      GOOGLE_SPREADSHEET_ID: other.spreadsheetId,
      GOOGLE_SHEET_NAME: other.sheetName,
    }).target();

    expect(result).toEqual({ ok: true, target: objectId(other) });
    expect(objectId(other)).not.toBe(objectId(LOCATION));
    const stub = getWriteCoordinator(env.WRITE_COORDINATOR, other);
    const stored = await runInDurableObject(stub, (_, state) =>
      state.storage.list(),
    );
    expect(stored.size).toBe(0);
  });

  it("reports missing configuration by code only", async () => {
    const result = await admin({
      GOOGLE_SPREADSHEET_ID: "",
      GOOGLE_SHEET_NAME: "",
    }).target();

    expect(result).toEqual({ ok: false, code: "CONFIGURATION_ERROR" });
  });
});

describe("administrative surface", () => {
  it("is RPC only", () => {
    expect(Object.getOwnPropertyNames(JournalAdmin.prototype).sort()).toEqual([
      "constructor",
      "target",
    ]);
    expect("fetch" in JournalAdmin.prototype).toBe(false);
    expect(Object.keys(worker).sort()).toEqual([
      "JournalAdmin",
      "WriteCoordinator",
      "default",
    ]);
    expect(Object.keys(worker.default)).toEqual(["fetch"]);
  });

  it.each(["/admin", "/journal", "/JournalAdmin", "/target", "/rpc"])(
    "is not reachable at %s with the MCP bearer token",
    async (path) => {
      for (const method of ["GET", "POST"]) {
        const response = await authorizedWorkerFetch(
          `https://example.com${path}`,
          { method },
        );
        expect(response.status).toBe(404);
      }
    },
  );
});

describe("admin/wrangler.test-worker.jsonc", () => {
  const config = JSON.parse(
    adminConfigText.replace(/^\s*\/\/.*$/gm, ""),
  ) as Record<string, unknown>;

  it("has nothing to deploy and reaches the test Worker only", () => {
    expect(config).not.toHaveProperty("main");
    expect(config).not.toHaveProperty("routes");
    expect(config).not.toHaveProperty("vars");
    expect(config).toMatchObject({
      name: "google-sheets-crm-mcp-journal-admin",
      workers_dev: false,
      preview_urls: false,
      services: [
        {
          service: "google-sheets-crm-mcp-journal-test",
          entrypoint: "JournalAdmin",
        },
        { service: "google-sheets-crm-mcp-journal-test" },
      ],
    });
  });
});
