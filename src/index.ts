/**
 * Cloudflare Worker entry point.
 *
 * Deliberately thin: it adapts the Workers runtime interface to the
 * application's request handler and holds no application logic.
 */
import { handleRequest } from "./http/router";

// The write coordinator Durable Object class (ADR-004). Wrangler binds it as
// WRITE_COORDINATOR; the exported name must not change (see wrangler.jsonc).
export { WriteCoordinator } from "./coordinator/write-coordinator-object";

export default {
  fetch: (request, env) => handleRequest(request, env),
} satisfies ExportedHandler<Env>;
