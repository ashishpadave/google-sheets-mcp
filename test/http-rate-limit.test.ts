import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  mcpRateLimiter,
  RATE_LIMIT_BURST,
  RateLimiter,
} from "../src/http/rate-limit";
import { handleRequest } from "../src/http/router";
import { workerFetch } from "./helpers/worker";

const START = Date.UTC(2026, 0, 1);

describe("RateLimiter", () => {
  let limiter: RateLimiter;

  beforeEach(() => {
    limiter = new RateLimiter();
  });

  /** Takes `count` permits at one instant; returns how many were granted. */
  function takeMany(count: number, now: number, caller = "a"): number {
    let granted = 0;
    for (let i = 0; i < count; i++) {
      granted += limiter.take(caller, now).allowed ? 1 : 0;
    }
    return granted;
  }

  it("admits a burst of exactly 10", () => {
    expect(takeMany(10, START)).toBe(10);
    expect(limiter.take("a", START)).toEqual({
      allowed: false,
      retryAfterSeconds: 1,
    });
  });

  it("returns one permit per second, at the exact millisecond", () => {
    takeMany(10, START);
    expect(limiter.take("a", START + 999).allowed).toBe(false);
    expect(limiter.take("a", START + 1_000).allowed).toBe(true);
    expect(limiter.take("a", START + 1_000).allowed).toBe(false);
    expect(limiter.take("a", START + 1_999).allowed).toBe(false);
    expect(limiter.take("a", START + 2_000).allowed).toBe(true);
  });

  it("sustains 60 requests per minute without refusing any", () => {
    for (let second = 0; second < 300; second++) {
      expect(limiter.take("a", START + second * 1_000).allowed).toBe(true);
    }
    // One per second leaves the burst allowance available.
    expect(takeMany(20, START + 300_000)).toBe(10);
  });

  it("holds sustained excess traffic to 60 per minute after the burst", () => {
    const admitted: number[] = [];
    for (let ms = 0; ms < 180_000; ms += 100) {
      if (limiter.take("a", START + ms).allowed) {
        admitted.push(ms);
      }
    }
    const inMinute = (n: number) =>
      admitted.filter((ms) => Math.floor(ms / 60_000) === n).length;
    // The burst, then one at each of the seconds 1 to 59.
    expect(inMinute(0)).toBe(69);
    expect(inMinute(1)).toBe(60);
    expect(inMinute(2)).toBe(60);
  });

  it("admits at most 70 in any 60 seconds, both ends included", () => {
    let granted = 0;
    for (let ms = 0; ms <= 60_000; ms += 100) {
      granted += takeMany(12, START + ms);
    }
    expect(granted).toBe(70);
  });

  it("refills to the burst size and no further", () => {
    takeMany(10, START);
    expect(takeMany(20, START + 9_999)).toBe(9);
    expect(takeMany(20, START + 3_600_000)).toBe(10);
  });

  it("does not charge refused requests", () => {
    takeMany(10, START);
    expect(takeMany(500, START + 500)).toBe(0);
    expect(limiter.take("a", START + 1_000).allowed).toBe(true);
  });

  it("counts each caller separately", () => {
    expect(takeMany(11, START, "a")).toBe(10);
    expect(takeMany(11, START, "b")).toBe(10);
    expect(limiter.take("a", START).allowed).toBe(false);
  });

  it("recovers when the clock moves backwards", () => {
    takeMany(10, START);
    const earlier = START - 3_600_000;
    expect(limiter.take("a", earlier)).toEqual({
      allowed: false,
      retryAfterSeconds: 1,
    });
    // It refills from the new time, not once the clock has caught up.
    expect(limiter.take("a", earlier + 1_000).allowed).toBe(true);
    expect(limiter.take("a", earlier + 1_000).allowed).toBe(false);
  });
});

describe("the MCP endpoint", () => {
  const MCP_URL = "http://localhost/mcp";
  const TOKEN = "first-token-Zm9vYmFyYmF6cXV4MDEyMzQ1Njc4OQ";
  const OTHER_TOKEN = "other-token-Zm9vYmFyYmF6cXV4MDEyMzQ1Njc4OQ";
  const CONSOLE = ["log", "info", "warn", "error", "debug", "trace"] as const;
  let consoleSpies: ReturnType<typeof vi.spyOn>[];

  beforeEach(() => {
    mcpRateLimiter.reset();
    vi.useFakeTimers({ toFake: ["Date"], now: START });
    consoleSpies = CONSOLE.map((method) =>
      vi.spyOn(console, method).mockImplementation(() => undefined),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function listTools(token: string | null): Request {
    return new Request(MCP_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(token !== null && { authorization: `Bearer ${token}` }),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
  }

  /** Sends one request to a Worker configured with `configured`. */
  function send(
    token: string | null = TOKEN,
    configured: unknown = TOKEN,
  ): Promise<Response> {
    return handleRequest(listTools(token), {
      ...env,
      MCP_BEARER_TOKEN: configured,
    } as Env);
  }

  async function exhaust(token = TOKEN): Promise<void> {
    for (let i = 0; i < RATE_LIMIT_BURST; i++) {
      expect((await send(token, token)).status).toBe(200);
    }
    expect((await send(token, token)).status).toBe(429);
  }

  it("answers 429 with Retry-After, and exposes or logs no token", async () => {
    await exhaust();
    const response = await send();

    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("1");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect([...response.headers.keys()].sort()).toEqual([
      "cache-control",
      "content-type",
      "retry-after",
    ]);
    expect(await response.json()).toEqual({
      error: {
        code: "RATE_LIMITED",
        message:
          "Too many requests. Retry after the time in the Retry-After header.",
      },
    });
    expect(consoleSpies.flatMap((spy) => spy.mock.calls)).toEqual([]);
  });

  it("serves the client again after the Retry-After time", async () => {
    await exhaust();
    vi.setSystemTime(START + 1_000);
    expect((await send()).status).toBe(200);
    expect((await send()).status).toBe(429);
  });

  it("identifies the token by its digest, never by the token", async () => {
    const take = vi.spyOn(mcpRateLimiter, "take");
    await send();
    expect(take).toHaveBeenCalledOnce();
    expect(take.mock.calls[0]?.[0]).toMatch(/^[0-9a-f]{64}$/);
  });

  it("limits distinct tokens separately", async () => {
    await exhaust(TOKEN);
    await exhaust(OTHER_TOKEN);
  });

  it("counts every authenticated method", async () => {
    for (let i = 0; i < RATE_LIMIT_BURST; i++) {
      const request = new Request(MCP_URL, {
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      const configured = { ...env, MCP_BEARER_TOKEN: TOKEN } as Env;
      expect((await handleRequest(request, configured)).status).toBe(405);
    }
    expect((await send()).status).toBe(429);
  });

  it("rejects bad credentials with 401 whether or not the limit is reached", async () => {
    const REJECTED = [null, OTHER_TOKEN, `${TOKEN}A`];
    for (let i = 0; i < 2 * RATE_LIMIT_BURST; i++) {
      expect((await send(REJECTED[i % 3])).status).toBe(401);
    }
    // They used none of the token's allowance.
    await exhaust();
    for (const token of REJECTED) {
      const response = await send(token);
      expect(response.status).toBe(401);
      expect(response.headers.has("retry-after")).toBe(false);
    }
  });

  it("still fails closed when the configured token is invalid", async () => {
    await exhaust();
    expect((await send(TOKEN, "")).status).toBe(500);
  });

  it("does not limit GET /health", async () => {
    await exhaust();
    const response = await workerFetch("http://localhost/health");
    expect(response.status).toBe(200);
  });

  it("applies through the Worker's entry point", async () => {
    const statuses: number[] = [];
    for (let i = 0; i <= RATE_LIMIT_BURST; i++) {
      const response = await workerFetch(listTools(env.MCP_BEARER_TOKEN));
      statuses.push(response.status);
    }
    expect(statuses).toEqual([...Array(RATE_LIMIT_BURST).fill(200), 429]);
  });
});
