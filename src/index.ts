/**
 * Cloudflare Worker entry point.
 *
 * Deliberately thin: it adapts the Workers runtime interface to the
 * application's request handler and holds no application logic.
 */
import { handleRequest } from "./http/router";

export default {
  fetch: (request, env) => handleRequest(request, env),
} satisfies ExportedHandler<Env>;
