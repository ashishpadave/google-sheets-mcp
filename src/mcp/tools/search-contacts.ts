/**
 * The `search_contacts` MCP tool (FR-03, architecture section 5.1).
 *
 * A thin adapter: the SDK validates arguments against the application's
 * input schema, the application service does the search through the
 * `ContactRepository` port, and failures become safe tool errors. No Google
 * Sheets logic lives here, and the tool never writes.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { ContactRepository } from "../../application/contacts/contact-repository";
import {
  CONTACT_RESULT_FIELDS,
  SEARCH_LIMITS,
  searchContacts,
  searchContactsInputSchema,
} from "../../application/contacts/search-contacts";
import { toolErrorResult } from "../tool-errors";

export const SEARCH_CONTACTS_TOOL = "search_contacts";

const DESCRIPTION = [
  "Search the configured contact register.",
  "Finds contacts whose name, email, phone or company contains the query, ignoring case.",
  "Notes are not searched.",
  `The query is trimmed and must be 1-${SEARCH_LIMITS.queryMaxLength} characters.`,
  `Returns at most \`limit\` contacts, in register order: ${SEARCH_LIMITS.defaultLimit} by default, ${SEARCH_LIMITS.maxLimit} at most.`,
  "No match returns an empty list. Read-only.",
].join(" ");

const contactOutputSchema = z
  .object(
    Object.fromEntries(
      CONTACT_RESULT_FIELDS.map((field) => [field, z.string()]),
    ) as Record<(typeof CONTACT_RESULT_FIELDS)[number], z.ZodString>,
  )
  .strict();

export const searchContactsOutputSchema = z
  .object({
    contacts: z.array(contactOutputSchema),
    count: z.number().int().min(0).max(SEARCH_LIMITS.maxLimit),
  })
  .strict();

/**
 * Registers `search_contacts`. `repository` is called on each invocation,
 * so a configuration problem is reported as that call's error and does not
 * prevent tool discovery.
 */
export function registerSearchContactsTool(
  server: McpServer,
  repository: () => ContactRepository,
): void {
  server.registerTool(
    SEARCH_CONTACTS_TOOL,
    {
      title: "Search contacts",
      description: DESCRIPTION,
      inputSchema: searchContactsInputSchema,
      outputSchema: searchContactsOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const result = await searchContacts(repository(), input);
        const structuredContent = {
          contacts: result.contacts,
          count: result.count,
        };
        return {
          content: [{ type: "text", text: JSON.stringify(structuredContent) }],
          structuredContent,
        };
      } catch (error) {
        return toolErrorResult(SEARCH_CONTACTS_TOOL, error);
      }
    },
  );
}
