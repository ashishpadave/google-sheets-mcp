/**
 * Maps a failure inside a tool to a safe MCP tool error (architecture,
 * section 10).
 *
 * The client receives a stable `code` and a fixed message only. Messages
 * never contain credentials, access tokens, authorization headers, Google's
 * response text, configured values or contact data. The one log line per
 * failure carries the tool name, code and, for repository errors, the
 * specific reason: never a message, a value or a stack trace.
 */
import type { CallToolResult } from "@modelcontextprotocol/server";
import { ZodError } from "zod";
import {
  ContactRepositoryError,
  type ContactRepositoryErrorCode,
} from "../application/contacts/contact-repository";
import { ConfigurationError } from "../config/config";

export interface ToolError {
  readonly code: ContactRepositoryErrorCode;
  readonly message: string;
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
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ error: toolError }) }],
  };
}
