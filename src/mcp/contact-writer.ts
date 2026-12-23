/**
 * The write coordinator, as the MCP write tools see it. In production this
 * forwards to the Durable Object (`handler.ts`); tests may supply any
 * implementation of the same contract. Each tool depends only on the method
 * it calls.
 */
import type {
  AddContactResult,
  EnhanceContactResult,
} from "../application/writes/write-coordinator";
import type { AddContactInput, EnhanceContactInput } from "../domain/contacts";

export interface ContactWriter {
  addContact(input: AddContactInput): Promise<AddContactResult>;
  enhanceContact(input: EnhanceContactInput): Promise<EnhanceContactResult>;
}
