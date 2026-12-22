/**
 * The `add_contact` MCP tool (FR-04, FR-08; architecture, sections 5.2 and
 * 9).
 *
 * A thin adapter: the SDK validates and normalizes arguments with the
 * domain's canonical `addContactInputSchema`, the add is forwarded to the
 * write coordinator (in production, the single Durable Object; ADR-004), and
 * the coordinator's result is mapped to structured content or a safe tool
 * error. The idempotency, duplicate and append rules all live in the
 * coordinator. This module never calls the contact repository, so it has no
 * write path of its own.
 */
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { AddContactResult } from "../../application/writes/write-coordinator";
import {
  type AddContactInput,
  addContactInputSchema,
  CONTACT_FIELD_LIMITS,
  contactSchema,
} from "../../domain/contacts";
import { toolErrorResult, writeErrorResult } from "../tool-errors";

export const ADD_CONTACT_TOOL = "add_contact";

/**
 * The write coordinator, as the tool sees it. In production this forwards
 * to the Durable Object (`../handler.ts`); tests may supply any
 * implementation of the same contract.
 */
export interface ContactWriter {
  addContact(input: AddContactInput): Promise<AddContactResult>;
}

const { name, email, phone, company, notes } = CONTACT_FIELD_LIMITS;

const DESCRIPTION = [
  "Add one contact to the configured contact register.",
  `Arguments: idempotency_key (required UUID), name (required, at most ${name.max} characters), and optional email (at most ${email.max}), phone (at most ${phone.max}), company (at most ${company.max}) and notes (at most ${notes.max}).`,
  "Email or phone is required. Values are trimmed; no other argument is accepted.",
  "Idempotency: generate one new UUID for each logical add and send the same key, with the same values, when retrying that add (for example after a timeout or lost response).",
  "A retry returns the contact already created (outcome IDEMPOTENT_REPLAY) and writes nothing.",
  "Reusing a key with different values is an IDEMPOTENCY_CONFLICT error. Never reuse a key for a different contact.",
  "Duplicates: if contacts with the same email (ignoring case and surrounding spaces) already exist, nothing is written and nothing is changed.",
  "The result has outcome DUPLICATE_CONTACT and lists every matching contact with a field-by-field comparison (missing, equal, different, not_proposed) and its record_version.",
  "Show these to the user; do not treat a duplicate result as a saved contact.",
  "outcome CREATED means exactly one contact was appended by this call.",
].join(" ");

const fieldComparisonSchema = z
  .object({
    status: z.enum(["missing", "equal", "different", "not_proposed"]),
    existing: z.string(),
    proposed: z.string(),
  })
  .strict();

const duplicateCandidateSchema = z
  .object({
    contact: contactSchema,
    record_version: z.string(),
    fields: z
      .object({
        name: fieldComparisonSchema,
        email: fieldComparisonSchema,
        phone: fieldComparisonSchema,
        company: fieldComparisonSchema,
        notes: fieldComparisonSchema,
      })
      .strict(),
  })
  .strict();

/**
 * Structured content of a non-error result. `written` says whether this
 * call appended a row: true only for `CREATED`.
 */
export const addContactOutputSchema = z.discriminatedUnion("outcome", [
  z
    .object({
      outcome: z.literal("CREATED"),
      written: z.literal(true),
      contact: contactSchema,
      operation_id: z.string(),
    })
    .strict(),
  z
    .object({
      outcome: z.literal("IDEMPOTENT_REPLAY"),
      written: z.literal(false),
      contact: contactSchema,
    })
    .strict(),
  z
    .object({
      outcome: z.literal("DUPLICATE_CONTACT"),
      written: z.literal(false),
      candidates: z.array(duplicateCandidateSchema).min(1),
    })
    .strict(),
]);

export type AddContactOutput = z.infer<typeof addContactOutputSchema>;

/**
 * Registers `add_contact`. `writer` is called on each invocation, so a
 * configuration problem is reported as that call's error and does not
 * prevent tool discovery.
 */
export function registerAddContactTool(
  server: McpServer,
  writer: () => ContactWriter,
): void {
  server.registerTool(
    ADD_CONTACT_TOOL,
    {
      title: "Add contact",
      description: DESCRIPTION,
      inputSchema: addContactInputSchema,
      outputSchema: addContactOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        // Retrying with the same idempotency key and values has no further
        // effect.
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => {
      let result: AddContactResult;
      try {
        result = await writer().addContact(input);
      } catch (error) {
        return toolErrorResult(ADD_CONTACT_TOOL, error);
      }
      return toCallToolResult(result);
    },
  );
}

/** Maps the coordinator's result to the tool result. */
export function toCallToolResult(result: AddContactResult): CallToolResult {
  if (result.ok) {
    return structured(
      result.outcome === "CREATED"
        ? {
            outcome: "CREATED",
            written: true,
            contact: result.contact,
            operation_id: result.operation_id,
          }
        : {
            outcome: "IDEMPOTENT_REPLAY",
            written: false,
            contact: result.contact,
          },
    );
  }
  switch (result.code) {
    case "DUPLICATE_CONTACT":
      // A business result, not a failure.
      return structured({
        outcome: "DUPLICATE_CONTACT",
        written: false,
        candidates: [...result.candidates],
      });
    case "IDEMPOTENCY_CONFLICT":
      return writeErrorResult(ADD_CONTACT_TOOL, result.code, {
        contact_id: result.contact_id,
      });
    default:
      return writeErrorResult(
        ADD_CONTACT_TOOL,
        result.code,
        result.operation_id === undefined
          ? {}
          : { operation_id: result.operation_id },
      );
  }
}

function structured(content: AddContactOutput): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(content) }],
    structuredContent: content,
  };
}
