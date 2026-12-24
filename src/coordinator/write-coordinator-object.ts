/**
 * The write coordinator Durable Object (ADR-004).
 *
 * One instance, addressed by `getWriteCoordinator` (`identity.ts`), serves
 * every write for the configured spreadsheet. This class is a thin adapter:
 * it connects the Cloudflare-free `ContactWriteCoordinator` to the object's
 * durable storage and to the Google Sheets repository. The coordinator, and
 * with it the write queue, is created once per object instance, so every
 * call into this instance shares the same queue.
 *
 * The class name `WriteCoordinator`, its binding and its namespace are a
 * compatibility commitment (see wrangler.jsonc).
 *
 * No route or MCP tool exposes this object's administrative methods. They
 * are reached only through the RPC-only `JournalAdmin` entrypoint (ADR-006).
 * There is no way to inspect or resolve journal entries yet.
 */
import { DurableObject } from "cloudflare:workers";
import {
  type AddContactResult,
  ContactWriteCoordinator,
  type EnhanceContactResult,
} from "../application/writes/write-coordinator";
import { ConfigurationError, getConfig } from "../config/config";
import type { AddContactInput, EnhanceContactInput } from "../domain/contacts";
import { getIsolateContactRepository } from "../sheets/google-sheets-contact-repository";
import { DurableObjectJournalStore } from "./journal-store";

export class WriteCoordinator extends DurableObject<Env> {
  #coordinator: ContactWriteCoordinator | undefined;

  /**
   * Adds one contact: the idempotency check, the duplicate-email check and
   * the journaled append, in one critical section. See
   * `ContactWriteCoordinator.add`.
   */
  async addContact(request: AddContactInput): Promise<AddContactResult> {
    const coordinator = this.#getCoordinator();
    return coordinator instanceof ContactWriteCoordinator
      ? coordinator.add(request)
      : coordinator;
  }

  /**
   * Enhances one existing contact: the freshness check, the change plan,
   * the duplicate-email check and the journaled update, in one critical
   * section. See `ContactWriteCoordinator.enhance`.
   */
  async enhanceContact(
    request: EnhanceContactInput,
  ): Promise<EnhanceContactResult> {
    const coordinator = this.#getCoordinator();
    return coordinator instanceof ContactWriteCoordinator
      ? coordinator.enhance(request)
      : coordinator;
  }

  /**
   * This object's own ID, which the operator tool compares with the ID it
   * expects (ADR-006). Needs no signature: the ID is a hash that reveals
   * nothing about the spreadsheet. Does not touch storage or Google Sheets.
   */
  adminTarget(): string {
    return this.ctx.id.toString();
  }

  /** The object's one coordinator, or the result when it cannot be created. */
  #getCoordinator():
    | ContactWriteCoordinator
    | { ok: false; code: "CONFIGURATION_ERROR" | "INTERNAL_ERROR" } {
    try {
      this.#coordinator ??= new ContactWriteCoordinator({
        journal: new DurableObjectJournalStore(this.ctx.storage),
        repository: getIsolateContactRepository(getConfig(this.env)),
      });
      return this.#coordinator;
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
