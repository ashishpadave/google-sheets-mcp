/**
 * The write coordinator's deterministic identity (ADR-004, "Durable Object
 * identity and persistence").
 *
 * Every Worker isolate addresses the one coordinator for the configured
 * spreadsheet by the same name, derived only from the configured
 * spreadsheet ID and worksheet name. The name contains no version,
 * deployment ID, timestamp or other value that changes between deployments,
 * so normal deployments keep addressing the object that holds the journal.
 *
 * Changing the derivation would address a new, empty coordinator and hide
 * every `PENDING` and `UNRESOLVED` entry: it is a planned migration, never a
 * routine edit. Changing the configured spreadsheet or worksheet is a
 * reconfiguration: an operator must first confirm the current coordinator
 * holds no `PENDING` or `UNRESOLVED` entry.
 */
import type { AppConfig } from "../config/config";
import type { WriteCoordinator } from "./write-coordinator-object";

/**
 * The coordinator's object name: the JSON array `[spreadsheetId, sheetName]`.
 * JSON encoding keeps the two values unambiguous whatever characters the
 * worksheet name holds.
 */
export function writeCoordinatorName(
  config: Pick<AppConfig, "spreadsheetId" | "sheetName">,
): string {
  return JSON.stringify([config.spreadsheetId, config.sheetName]);
}

/** The stub of the coordinator for the configured spreadsheet and worksheet. */
export function getWriteCoordinator(
  namespace: DurableObjectNamespace<WriteCoordinator>,
  config: Pick<AppConfig, "spreadsheetId" | "sheetName">,
): DurableObjectStub<WriteCoordinator> {
  return namespace.getByName(writeCoordinatorName(config));
}
