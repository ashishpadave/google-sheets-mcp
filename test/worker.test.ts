import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
// Loads the Worker's module graph while this file is imported. Otherwise the
// first `exports.default` call loads it inside the first test, and under
// parallel test load that can exceed the 5-second test timeout.
import "../src/index";

const BASE_URL = "http://localhost";

function request(path: string, init?: RequestInit): Promise<Response> {
  return exports.default.fetch(new Request(`${BASE_URL}${path}`, init));
}

describe("GET /health", () => {
  it("responds 200 with a JSON status", async () => {
    const response = await request("/health");

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      "application/json; charset=utf-8",
    );
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ status: "ok" });
  });

  it("rejects other methods with 405 and an Allow header", async () => {
    const response = await request("/health", { method: "POST" });

    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("GET");
    expect(await response.json()).toEqual({
      error: { code: "METHOD_NOT_ALLOWED", message: "Method not allowed." },
    });
  });
});

describe("unknown paths", () => {
  it.each(["/", "/unknown", "/health/extra"])(
    "responds 404 for %s",
    async (path) => {
      const response = await request(path);

      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({
        error: { code: "NOT_FOUND", message: "Not found." },
      });
    },
  );
});
