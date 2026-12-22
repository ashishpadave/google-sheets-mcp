/**
 * Maps a failure inside a tool to a safe MCP tool error (architecture,
 * section 10).
 *
 * The client receives a stable `code` and a fixed message only. Messages
 * never contain credentials, access tokens, authorization headers, Google's
 * response text, configured values or contact data. The one log line per
 * failure carries the tool name, code and, for repository errors, the
 * specific reason, or for a write the server's operation ID: never a
 * message, a contact value or a stack trace.
 */
import type { CallToolResult } from "@modelcontextprotocol/server";
import { ZodError } from "zod";
import {
  ContactRepositoryError,
  type ContactRepositoryErrorCode,
} from "../application/contacts/contact-repository";
import type { WriteErrorCode } from "../application/writes/write-coordinator";
import { ConfigurationError } from "../config/config";

/** Safe tool error codes (architecture, section 10). */
export type ToolErrorCode =
  ContactRepositoryErrorCode | WriteErrorCode | "IDEMPOTENCY_CONFLICT";

export interface ToolError {
  readonly code: ToolErrorCode;
  readonly message: string;
  /** A write's journaled operation, when one was created. */
  readonly operation_id?: string;
  /** For `IDEMPOTENCY_CONFLICT`: the contact the key derives. */
  readonly contact_id?: string;
}

const CONFIGURATION_MESSAGE =
  "The server's Google Sheets configuration is missing or invalid.";
const VALIDATION_MESSAGE = "The tool input is invalid.";
const INTERNAL_MESSAGE = "An internal error occurred.";

export function toToolError(error: unknown): ToolError {
  if (error instanceof ContactRepositoryError) {
    // Repository messages are fixed strings written to be shown.
    return { code: error.code, message: error.message };
  }
  if (error instanceof ConfigurationError) {
    // Its message names variables only, but the client needs no more than this.
    return { code: "CONFIGURATION_ERROR", message: CONFIGURATION_MESSAGE };
  }
  if (error instanceof ZodError) {
    return { code: "VALIDATION_ERROR", message: VALIDATION_MESSAGE };
  }
  return { code: "INTERNAL_ERROR", message: INTERNAL_MESSAGE };
}

/**
 * Fixed messages for failures a write reports as a code only. The write
 * coordinator returns codes, not repository reasons, so these describe the
 * category.
 */
const WRITE_MESSAGES: Record<ToolErrorCode, string> = {
  VALIDATION_ERROR: VALIDATION_MESSAGE,
  CONFIGURATION_ERROR: CONFIGURATION_MESSAGE,
  SHEET_NOT_FOUND: "The configured spreadsheet or worksheet was not found.",
  SHEET_SCHEMA_MISMATCH:
    "The worksheet does not match the contact register's contract.",
  CONTACT_NOT_FOUND: "No contact has that ID.",
  UPSTREAM_RATE_LIMITED: "Google rate-limited the Sheets API request.",
  UPSTREAM_TIMEOUT: "The Sheets API did not answer in time.",
  UPSTREAM_UNAVAILABLE: "The Sheets API is unavailable or returned an error.",
  INTERNAL_ERROR: INTERNAL_MESSAGE,
  IDEMPOTENCY_CONFLICT:
    "A contact with different values was already added with this idempotency key. Nothing was written. Use a new idempotency key for a different contact.",
  WRITE_UNRESOLVED:
    "The outcome of a write could not be established, or an earlier unresolved write is blocking writes. Writes are blocked until an operator resolves it. Do not retry this add with a new idempotency key.",
};

/**
 * The tool result for a write that failed with `code`, after logging it.
 * `details` holds server identifiers only (`operation_id`, `contact_id`),
 * never contact values; the operation ID is also logged for correlation.
 */
export function writeErrorResult(
  tool: string,
  code: ToolErrorCode,
  details: { readonly operation_id?: string; readonly contact_id?: string },
): CallToolResult {
  console.error(
    JSON.stringify({
      event: "tool_error",
      tool,
      code,
      ...(details.operation_id !== undefined && {
        operation_id: details.operation_id,
      }),
    }),
  );
  return errorResult({ code, message: WRITE_MESSAGES[code], ...details });
}

function errorResult(error: ToolError): CallToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ error }) }],
  };
}

/** The tool result for a failure, after logging its safe category. */
export function toolErrorResult(tool: string, error: unknown): CallToolResult {
  const toolError = toToolError(error);
  console.error(
    JSON.stringify({
      event: "tool_error",
      tool,
      code: toolError.code,
      ...(error instanceof ContactRepositoryError && { reason: error.reason }),
    }),
  );
  return errorResult(toolError);
}
