/**
 * Test-only Worker entry for the auth integration test. Not part of the
 * deployable Worker: `wrangler.jsonc` still points at `src/index.ts`.
 *
 * `GET /token` obtains an access token exactly as production code will:
 * configuration from `getConfig(env)`, the isolate-scoped provider from
 * `getIsolateAccessTokenProvider`, and the global `fetch`. Each call through
 * `exports.default.fetch` is a separate Worker request, so concurrent calls
 * exercise the request boundary that the in-flight exchange is shared across.
 */
import { getConfig } from "../../src/config/config";
import { getIsolateAccessTokenProvider } from "../../src/google/access-token-provider";
import { GoogleAuthError } from "../../src/google/errors";

export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname !== "/token") {
      return new Response("not found", { status: 404 });
    }
    try {
      const provider = getIsolateAccessTokenProvider(
        getConfig(env).serviceAccount,
      );
      return Response.json({ token: await provider.getAccessToken() });
    } catch (error) {
      if (error instanceof GoogleAuthError) {
        return Response.json({ error: error.reason }, { status: 502 });
      }
      return Response.json(
        { error: error instanceof Error ? error.name : "unknown" },
        { status: 500 },
      );
    }
  },
} satisfies ExportedHandler<Env>;
