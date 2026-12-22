/**
 * Node.js side of the auth integration test (runs in the Vitest host, not in
 * workerd). It generates a throwaway service-account key and stands in for
 * Google's token endpoint as Miniflare's outbound service, so every `fetch`
 * made by the test Worker passes through here.
 *
 * - `POST https://oauth2.googleapis.com/token` verifies the JWT-bearer grant
 *   against the generated public key, counts the exchange and answers after
 *   a delay, so that concurrent requests overlap while it is in flight.
 * - `https://token-mock.test/*` is a control channel for the test: read the
 *   statistics, reset them, or make the next exchanges fail.
 * Anything else is refused, so the test never reaches the network.
 */
import { createVerify, generateKeyPairSync } from "node:crypto";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const CONTROL_ORIGIN = "https://token-mock.test";
const RESPONSE_DELAY_MS = 250;

export interface TokenEndpointStats {
  exchanges: number;
  invalidAssertions: number;
  unexpectedRequests: number;
}

export function createTokenEndpointMock() {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const clientEmail = "integration@example-project.iam.gserviceaccount.com";

  const stats: TokenEndpointStats = {
    exchanges: 0,
    invalidAssertions: 0,
    unexpectedRequests: 0,
  };
  let failuresRemaining = 0;

  function verifyAssertion(assertion: string): boolean {
    const [header, claims, signature] = assertion.split(".");
    if (
      header === undefined ||
      claims === undefined ||
      signature === undefined
    ) {
      return false;
    }
    const verifier = createVerify("RSA-SHA256");
    verifier.update(`${header}.${claims}`);
    const decoded = JSON.parse(
      Buffer.from(claims, "base64url").toString("utf8"),
    );
    return (
      verifier.verify(publicKey, Buffer.from(signature, "base64url")) &&
      decoded.iss === clientEmail &&
      decoded.aud === TOKEN_URL
    );
  }

  async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.origin === CONTROL_ORIGIN) {
      if (url.pathname === "/stats") {
        return Response.json(stats);
      }
      if (url.pathname === "/reset") {
        stats.exchanges = 0;
        stats.invalidAssertions = 0;
        stats.unexpectedRequests = 0;
        failuresRemaining = 0;
        return Response.json({ ok: true });
      }
      if (url.pathname === "/fail") {
        failuresRemaining = Number(url.searchParams.get("count") ?? "1");
        return Response.json({ ok: true });
      }
    }

    if (request.method !== "POST" || url.href !== TOKEN_URL) {
      stats.unexpectedRequests++;
      return new Response("unexpected request", { status: 599 });
    }

    const form = new URLSearchParams(await request.text());
    const assertion = form.get("assertion") ?? "";
    if (
      form.get("grant_type") !==
        "urn:ietf:params:oauth:grant-type:jwt-bearer" ||
      !verifyAssertion(assertion)
    ) {
      stats.invalidAssertions++;
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }

    const exchange = ++stats.exchanges;
    await new Promise((resolve) => setTimeout(resolve, RESPONSE_DELAY_MS));
    if (failuresRemaining > 0) {
      failuresRemaining--;
      return new Response("unavailable", { status: 503 });
    }
    return Response.json({
      access_token: `integration-token-${exchange}`,
      expires_in: 3599,
      token_type: "Bearer",
    });
  }

  const bindings = {
    GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify({
      type: "service_account",
      client_email: clientEmail,
      private_key: privateKey,
    }),
    GOOGLE_SPREADSHEET_ID: "1IntegrationTestSpreadsheetId_000000000000",
    GOOGLE_SHEET_NAME: "Contacts",
    MCP_BEARER_TOKEN: "integration-test-bearer-token-0123456789",
  };

  return { handle, bindings };
}
