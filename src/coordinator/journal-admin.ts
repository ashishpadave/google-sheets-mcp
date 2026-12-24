/**
 * The journal administration entrypoint (ADR-006).
 *
 * RPC methods only, with no `fetch` handler, so it has no HTTP surface. The
 * local operator tool calls it through a Wrangler remote service binding. The
 * public Worker (the default export) never refers to it.
 *
 * It addresses the write coordinator and passes the call on. It checks
 * nothing itself: the coordinator verifies each request's signature. It
 * needs the spreadsheet ID and worksheet name, not the Worker's secrets.
 */
import { WorkerEntrypoint } from "cloudflare:workers";
import type {
  InspectJournalResult,
  ListJournalResult,
} from "../application/journal-admin/journal-administration";
import { ConfigurationError, getCoordinatorLocation } from "../config/config";
import { getWriteCoordinator } from "./identity";
import type { WriteCoordinator } from "./write-coordinator-object";

/** The write coordinator could not be addressed or did not answer. */
export type AdminUnavailable = {
  ok: false;
  code: "CONFIGURATION_ERROR" | "INTERNAL_ERROR";
};

export type AdminTargetResult = { ok: true; target: string } | AdminUnavailable;

export class JournalAdmin extends WorkerEntrypoint<Env> {
  /** The ID of the write coordinator object that this Worker addresses. */
  target(): Promise<AdminTargetResult> {
    return callCoordinator(this.env, async (coordinator) => ({
      ok: true,
      target: await coordinator.adminTarget(),
    }));
  }

  /** `journal list`, for a signed request. */
  list(request: unknown): Promise<ListJournalResult | AdminUnavailable> {
    return callCoordinator(
      this.env,
      async (coordinator) => await coordinator.listJournal(request),
    );
  }

  /** `journal inspect`, for a signed request. */
  inspect(request: unknown): Promise<InspectJournalResult | AdminUnavailable> {
    return callCoordinator(
      this.env,
      async (coordinator) => await coordinator.inspectJournal(request),
    );
  }
}

async function callCoordinator<R>(
  env: Env,
  call: (coordinator: DurableObjectStub<WriteCoordinator>) => Promise<R>,
): Promise<R | AdminUnavailable> {
  try {
    return await call(
      getWriteCoordinator(env.WRITE_COORDINATOR, getCoordinatorLocation(env)),
    );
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
