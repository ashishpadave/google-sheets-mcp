/**
 * Calls the Worker's own `fetch` handler, so tests cover the entry point,
 * router, authentication and MCP handler together.
 *
 * The bearer token is the synthetic one `vitest.config.ts` binds, never the
 * one in a local `.dev.vars`.
 */
import { env, exports } from "cloudflare:workers";
import { mcpRateLimiter } from "../../src/http/rate-limit";

/** Sends the request as it is, without adding credentials. */
export function workerFetch(
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> {
  return exports.default.fetch(new Request(input, init));
}

/**
 * Sends the request with the configured bearer token. The tests of one file
 * share an isolate and this token, so earlier usage is forgotten first. The
 * rate limit has its own tests (`test/http-rate-limit.test.ts`).
 */
export function authorizedWorkerFetch(
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> {
  mcpRateLimiter.reset();
  const request = new Request(input, init);
  request.headers.set("authorization", `Bearer ${env.MCP_BEARER_TOKEN}`);
  return exports.default.fetch(request);
}
