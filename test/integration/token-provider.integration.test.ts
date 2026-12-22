/**
 * Integration test at the Worker request boundary (issue #20, AC10/AC11).
 *
 * Every `worker()` call is a separate Worker request into the test-only entry
 * `token-worker.ts`, in the same workerd isolate. The token endpoint is the
 * Node.js mock in `token-endpoint.node.ts`, reached through the Worker's real
 * global `fetch` (Miniflare's outbound service). The mock holds each exchange
 * open for 250 ms, so concurrent requests overlap while it is in flight.
 *
 * The phases share the isolate's token cache, so they run in order in one
 * test.
 */
import { exports } from "cloudflare:workers";
import { expect, it } from "vitest";

const CONCURRENT_REQUESTS = 10;

function worker(): Promise<Response> {
  return exports.default.fetch(new Request("http://localhost/token"));
}

async function control(path: string): Promise<Record<string, number>> {
  const response = await fetch(`https://token-mock.test${path}`);
  return response.json();
}

async function concurrentTokenRequests(): Promise<
  { status: number; body: Record<string, string> }[]
> {
  const responses = await Promise.all(
    Array.from({ length: CONCURRENT_REQUESTS }, () => worker()),
  );
  return Promise.all(
    responses.map(async (response) => ({
      status: response.status,
      body: (await response.json()) as Record<string, string>,
    })),
  );
}

it("concurrent Worker requests share one in-flight exchange, recover from failure and reuse the token", async () => {
  await control("/reset");

  // Phase 1: a failing exchange is shared by every concurrent request, and
  // all of them see the failure.
  await control("/fail?count=1");
  const failed = await concurrentTokenRequests();
  expect(failed).toEqual(
    Array(CONCURRENT_REQUESTS).fill({
      status: 502,
      body: { error: "TOKEN_ENDPOINT_ERROR" },
    }),
  );
  expect(await control("/stats")).toEqual({
    exchanges: 1,
    invalidAssertions: 0,
    unexpectedRequests: 0,
  });

  // Phase 2: the failure was not cached. Concurrent requests share one new
  // exchange and all succeed with its token.
  const succeeded = await concurrentTokenRequests();
  expect(succeeded).toEqual(
    Array(CONCURRENT_REQUESTS).fill({
      status: 200,
      body: { token: "integration-token-2" },
    }),
  );
  expect(await control("/stats")).toMatchObject({
    exchanges: 2,
    invalidAssertions: 0,
  });

  // Phase 3: later requests reuse the cached token without an exchange.
  const reused = await concurrentTokenRequests();
  expect(reused.map((result) => result.body["token"])).toEqual(
    Array(CONCURRENT_REQUESTS).fill("integration-token-2"),
  );
  expect(await control("/stats")).toEqual({
    exchanges: 2,
    invalidAssertions: 0,
    unexpectedRequests: 0,
  });
});
