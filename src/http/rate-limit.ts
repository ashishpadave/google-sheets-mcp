/**
 * Rate limit for the MCP endpoint (operational limits, section 3): 60
 * requests per minute with a burst of 10, per isolate and bearer token.
 *
 * Accounting is a token bucket. Each caller has 10 permits, one returns every
 * second up to that maximum, and a request takes one permit. So 10 requests
 * may arrive at once, then one per second, and at most 70 are admitted in any
 * 60 seconds. A refused request takes no permit and does not delay the next.
 *
 * The unit is the HTTP request, counted before its body is read. JSON-RPC
 * batches are refused (`batch.ts`), so a request makes at most one tool call.
 *
 * The state is in memory. Each Workers isolate counts separately and starts
 * again when it is evicted, so the limit is approximate, not global
 * (ADR-005). It is a safeguard, never something correctness depends on.
 */

/** 60 requests per minute: one permit returns every second. */
export const RATE_LIMIT_INTERVAL_MS = 1_000;
export const RATE_LIMIT_BURST = 10;

export type RateLimitDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly retryAfterSeconds: number };

export class RateLimiter {
  /**
   * The time at which each caller's bucket is full again. That one integer
   * describes the whole bucket, without fractional permits.
   *
   * Only authenticated callers get an entry, so there is one per token
   * configured during the isolate's lifetime and none needs to be evicted.
   */
  readonly #fullAt = new Map<string, number>();

  /** Takes one permit for `caller`, or says when the next is available. */
  take(caller: string, now: number = Date.now()): RateLimitDecision {
    const emptyBucketMs = RATE_LIMIT_BURST * RATE_LIMIT_INTERVAL_MS;
    // Never further away than an empty bucket needs, so that a clock that
    // moves backwards cannot lock the caller out.
    const fullAt = Math.min(
      Math.max(this.#fullAt.get(caller) ?? now, now),
      now + emptyBucketMs,
    );
    const next = fullAt + RATE_LIMIT_INTERVAL_MS;
    const waitMs = next - now - emptyBucketMs;
    if (waitMs > 0) {
      this.#fullAt.set(caller, fullAt);
      return { allowed: false, retryAfterSeconds: Math.ceil(waitMs / 1_000) };
    }
    this.#fullAt.set(caller, next);
    return { allowed: true };
  }

  /** Forgets all usage, as a new isolate would. */
  reset(): void {
    this.#fullAt.clear();
  }
}

/** This isolate's limiter for `/mcp`. */
export const mcpRateLimiter = new RateLimiter();
