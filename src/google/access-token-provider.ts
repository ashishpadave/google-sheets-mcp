/**
 * Service-account access-token provider.
 *
 * Signs an assertion, exchanges it for an access token and keeps the token
 * in memory until shortly before it expires. Within an isolate:
 * - a valid token is reused; one that is expired or near expiry is replaced;
 * - concurrent callers share one in-flight exchange instead of each starting
 *   their own;
 * - a failed exchange is not cached, so the next call starts a new one.
 *
 * The cache is an optimisation only. Isolates are evicted and requests are
 * spread across isolates (ADR-005), so every caller must be able to obtain a
 * token without it: correctness never depends on isolate memory.
 *
 * Cross-request safety in workerd: the shared promise resolves to plain
 * values only; the response body is read by the request that sent it. Each
 * caller also waits under its own deadline, so a caller is never left waiting
 * on an exchange that will not finish, for example because the request that
 * started it was cancelled. Once its deadline has passed, an in-flight
 * exchange is abandoned and the next caller starts a new one.
 */
import type { ServiceAccountCredentials } from "../config/config";
import { GoogleAuthError } from "./errors";
import {
  createSignedAssertion,
  importServiceAccountKey,
} from "./service-account-jwt";
import {
  type AccessToken,
  type FetchFn,
  TOKEN_REQUEST_TIMEOUT_MS,
  exchangeAssertion,
} from "./token-exchange";

/** A token is replaced once it is within this margin of its expiry. */
export const REFRESH_MARGIN_MS = 5 * 60 * 1000;

export interface AccessTokenProvider {
  /** Returns a valid access token. Throws `GoogleAuthError` on failure. */
  getAccessToken(): Promise<string>;
}

export interface GoogleAccessTokenProviderOptions {
  readonly credentials: ServiceAccountCredentials;
  /** Defaults to the global `fetch`. */
  readonly fetch?: FetchFn;
  /** Clock in milliseconds since the epoch. Defaults to `Date.now`. */
  readonly now?: () => number;
  /** Time limit for one exchange, including signing. */
  readonly timeoutMs?: number;
  readonly refreshMarginMs?: number;
}

interface InFlightExchange {
  readonly promise: Promise<AccessToken>;
  readonly deadlineMs: number;
}

export class GoogleAccessTokenProvider implements AccessTokenProvider {
  readonly #credentials: ServiceAccountCredentials;
  readonly #fetch: FetchFn;
  readonly #now: () => number;
  readonly #timeoutMs: number;
  readonly #refreshMarginMs: number;

  #cached: AccessToken | undefined;
  #inFlight: InFlightExchange | undefined;
  #signingKey: Promise<CryptoKey> | undefined;

  constructor(options: GoogleAccessTokenProviderOptions) {
    this.#credentials = options.credentials;
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.#now = options.now ?? Date.now;
    this.#timeoutMs = options.timeoutMs ?? TOKEN_REQUEST_TIMEOUT_MS;
    this.#refreshMarginMs = options.refreshMarginMs ?? REFRESH_MARGIN_MS;
  }

  async getAccessToken(): Promise<string> {
    const nowMs = this.#now();
    const cached = this.#cached;
    if (
      cached !== undefined &&
      nowMs < cached.expiresAtMs - this.#refreshMarginMs
    ) {
      return cached.token;
    }

    let exchange = this.#inFlight;
    if (exchange === undefined || nowMs >= exchange.deadlineMs) {
      exchange = this.#startExchange(nowMs);
    }
    const token = await withDeadline(
      exchange.promise,
      exchange.deadlineMs - nowMs,
    );
    return token.token;
  }

  #startExchange(nowMs: number): InFlightExchange {
    const deadlineMs = nowMs + this.#timeoutMs;
    const promise = this.#exchange(deadlineMs).then(
      (token) => {
        if (
          this.#cached === undefined ||
          token.expiresAtMs >= this.#cached.expiresAtMs
        ) {
          this.#cached = token;
        }
        if (this.#inFlight === exchange) {
          this.#inFlight = undefined;
        }
        return token;
      },
      (error: unknown) => {
        if (this.#inFlight === exchange) {
          this.#inFlight = undefined;
        }
        throw error;
      },
    );
    // Callers observe failures through `withDeadline`. This handler keeps an
    // abandoned exchange's failure from surfacing as an unhandled rejection.
    promise.catch(() => undefined);
    const exchange: InFlightExchange = { promise, deadlineMs };
    this.#inFlight = exchange;
    return exchange;
  }

  async #exchange(deadlineMs: number): Promise<AccessToken> {
    const signingKey = await this.#getSigningKey();
    const requestedAtMs = this.#now();
    const assertion = await createSignedAssertion({
      clientEmail: this.#credentials.clientEmail,
      signingKey,
      nowMs: requestedAtMs,
    });
    const remainingMs = deadlineMs - this.#now();
    if (remainingMs <= 0) {
      throw new GoogleAuthError("TOKEN_REQUEST_TIMEOUT");
    }
    return exchangeAssertion(assertion, {
      fetch: this.#fetch,
      requestedAtMs,
      timeoutMs: remainingMs,
    });
  }

  #getSigningKey(): Promise<CryptoKey> {
    if (this.#signingKey === undefined) {
      const imported = importServiceAccountKey(this.#credentials.privateKeyPem);
      this.#signingKey = imported;
      // A failed import is not kept: the next exchange tries again.
      imported.catch(() => {
        if (this.#signingKey === imported) {
          this.#signingKey = undefined;
        }
      });
    }
    return this.#signingKey;
  }
}

/** Settles like `promise`, or fails with a timeout after `ms`. */
function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
  if (ms <= 0) {
    return Promise.reject(new GoogleAuthError("TOKEN_REQUEST_TIMEOUT"));
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new GoogleAuthError("TOKEN_REQUEST_TIMEOUT")),
      ms,
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const isolateProviders = new WeakMap<
  ServiceAccountCredentials,
  GoogleAccessTokenProvider
>();

/**
 * Returns this isolate's provider for the given credentials, creating it on
 * first use. Pass the credentials object from `getConfig`, which is the same
 * object for every request in the isolate, so the token cache is shared.
 */
export function getIsolateAccessTokenProvider(
  credentials: ServiceAccountCredentials,
): AccessTokenProvider {
  let provider = isolateProviders.get(credentials);
  if (provider === undefined) {
    provider = new GoogleAccessTokenProvider({ credentials });
    isolateProviders.set(credentials, provider);
  }
  return provider;
}
