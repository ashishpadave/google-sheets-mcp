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

// Journal administration (ADR-006): RPC only, reachable through a service
// binding and never over public HTTP. The default export must not refer to it.
export { JournalAdmin } from "./coordinator/journal-admin";

export default {
  fetch: (request, env) => handleRequest(request, env),
} satisfies ExportedHandler<Env>;
