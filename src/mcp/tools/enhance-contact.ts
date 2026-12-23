/**
 * The `enhance_contact` MCP tool (FR-08; architecture, sections 5.3 and 9).
 *
 * A thin adapter, like `add_contact`: the SDK validates and normalizes
 * arguments with the domain's canonical `enhanceContactInputSchema`, which
 * requires `confirm: true`, the request is forwarded to the write
 * coordinator (in production, the single Durable Object; ADR-004), and the
 * coordinator's result is mapped to structured content or a safe tool error.
 * The freshness check, change planning, duplicate-email check and update all
 * live in the coordinator. This module never calls the contact repository.
 *
 * `confirm: true` is the client's statement that the user approved the exact
 * changes. The server cannot verify that, and it is not proof of consent.
 */
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { CONTACT_FIELD_NAMES } from "../../application/contacts/add-contact";
import type { EnhanceContactResult } from "../../application/writes/write-coordinator";
import {
  CONTACT_FIELD_LIMITS,
  contactSchema,
  enhanceContactInputSchema,
} from "../../domain/contacts";
import type { ContactWriter } from "../contact-writer";
import { toolErrorResult, writeErrorResult } from "../tool-errors";
import { duplicateCandidateSchema } from "./add-contact";

export const ENHANCE_CONTACT_TOOL = "enhance_contact";

const { name, email, phone, company, notes } = CONTACT_FIELD_LIMITS;

const DESCRIPTION = [
  "Update one existing contact in the configured contact register with changes the user has explicitly approved.",
  "Confirmation: before calling, show the user the selected contact and every exact change (current value and new value) and obtain their explicit approval.",
  "Set confirm to true only after that approval. If the user declines or has not answered, do not call this tool.",
  "The server cannot verify that a person approved; obtaining the approval is the client's responsibility.",
  "Arguments: contact_id (required, of the contact the user selected), expected_record_version (required, the record_version shown for that contact in a DUPLICATE_CONTACT result, copied unchanged), confirm (required, must be true), and fill_fields and/or replace_fields.",
  `Both field collections accept only name (at most ${name.max} characters), email (at most ${email.max}), phone (at most ${phone.max}), company (at most ${company.max}) and notes (at most ${notes.max}); values are trimmed and must not be blank.`,
  "fill_fields sets fields that are currently blank and never overwrites a value.",
  "replace_fields overwrites populated fields; include a field only if the user explicitly chose to replace its current value.",
  "A field must not be in both, and no other argument is accepted. If any field is in the wrong collection, the whole request is rejected.",
  "Stale preview: a STALE_CONTACT error means the contact changed since the preview. Nothing was written; obtain a fresh preview and a new approval before calling again.",
  "outcome ENHANCED means the contact was updated; changed_fields lists exactly the fields whose value changed.",
  "outcome DUPLICATE_CONTACT means other contacts already have the new email; nothing was written, and the matching contacts are listed. Do not treat it as a saved change.",
  "After a timeout or lost response, do not repeat the call: read the contact again first.",
].join(" ");

/**
 * Structured content of a non-error result. `written` says whether this
 * call updated the contact: true only for `ENHANCED`.
 */
export const enhanceContactOutputSchema = z.discriminatedUnion("outcome", [
  z
    .object({
      outcome: z.literal("ENHANCED"),
      written: z.literal(true),
      contact: contactSchema,
      changed_fields: z.array(z.enum(CONTACT_FIELD_NAMES)).min(1),
      operation_id: z.string(),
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

export type EnhanceContactOutput = z.infer<typeof enhanceContactOutputSchema>;

/**
 * Registers `enhance_contact`. `writer` is called on each invocation, so a
 * configuration problem is reported as that call's error and does not
 * prevent tool discovery.
 */
export function registerEnhanceContactTool(
  server: McpServer,
  writer: () => Pick<ContactWriter, "enhanceContact">,
): void {
  server.registerTool(
    ENHANCE_CONTACT_TOOL,
    {
      title: "Enhance contact",
      description: DESCRIPTION,
      inputSchema: enhanceContactInputSchema,
      outputSchema: enhanceContactOutputSchema,
      annotations: {
        readOnlyHint: false,
        // replace_fields overwrites stored values.
        destructiveHint: true,
        // There is no idempotency key: a repeated call is not a safe retry.
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => {
      let result: EnhanceContactResult;
      try {
        result = await writer().enhanceContact(input);
      } catch (error) {
        return toolErrorResult(ENHANCE_CONTACT_TOOL, error);
      }
      return toCallToolResult(result);
    },
  );
}

/** Maps the coordinator's result to the tool result. */
function toCallToolResult(result: EnhanceContactResult): CallToolResult {
  if (result.ok) {
    return structured({
      outcome: "ENHANCED",
      written: true,
      contact: result.contact,
      changed_fields: [...result.changed_fields],
      operation_id: result.operation_id,
    });
  }
  switch (result.code) {
    case "DUPLICATE_CONTACT":
      // A business result, not a failure.
      return structured({
        outcome: "DUPLICATE_CONTACT",
        written: false,
        candidates: [...result.candidates],
      });
    case "FILL_TARGET_POPULATED":
    case "REPLACE_TARGET_BLANK":
      return writeErrorResult(ENHANCE_CONTACT_TOOL, result.code, {
        fields: result.fields,
      });
    case "STALE_CONTACT":
    case "NO_EFFECTIVE_CHANGES":
      return writeErrorResult(ENHANCE_CONTACT_TOOL, result.code, {});
    default:
      return writeErrorResult(
        ENHANCE_CONTACT_TOOL,
        result.code,
        result.operation_id === undefined
          ? {}
          : { operation_id: result.operation_id },
      );
  }
}

function structured(content: EnhanceContactOutput): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(content) }],
    structuredContent: content,
  };
}
