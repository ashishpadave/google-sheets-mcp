/**
 * The journal administration entrypoint (ADR-006).
 *
 * RPC methods only, with no `fetch` handler, so it has no HTTP surface. The
 * local operator tool calls it through a Wrangler remote service binding. The
 * public Worker (the default export) never refers to it.
 *
 * It addresses the write coordinator and passes the call on. It needs the
 * spreadsheet ID and worksheet name, not the Worker's secrets.
 */
import { WorkerEntrypoint } from "cloudflare:workers";
import { ConfigurationError, getCoordinatorLocation } from "../config/config";
import { getWriteCoordinator } from "./identity";

export type AdminTargetResult =
  | { ok: true; target: string }
  | { ok: false; code: "CONFIGURATION_ERROR" | "INTERNAL_ERROR" };

export class JournalAdmin extends WorkerEntrypoint<Env> {
  /** The ID of the write coordinator object that this Worker addresses. */
  async target(): Promise<AdminTargetResult> {
    try {
      const coordinator = getWriteCoordinator(
        this.env.WRITE_COORDINATOR,
        getCoordinatorLocation(this.env),
      );
      return { ok: true, target: await coordinator.adminTarget() };
    } catch (error) {
      return {
        ok: false,
        code:
          error instanceof ConfigurationError
            ? "CONFIGURATION_ERROR"
            : "INTERNAL_ERROR",
      };
    }
  }
}
