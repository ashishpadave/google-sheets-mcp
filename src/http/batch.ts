/**
 * Refuses JSON-RPC batches: `POST` bodies whose top-level value is an array.
 *
 * The SDK would run every message of a batch from a 2025-era client, so one
 * request could carry up to 100 tool calls past the rate limit. The owner
 * decided to refuse them all, whatever their size or content (PR #58).
 *
 * The body is read from a clone with the SDK's own reader and size limit, and
 * parsed the way the SDK parses it, so the two cannot disagree on what is an
 * array. The request itself stays unread: a body that is too large, unreadable
 * or not JSON never reaches a tool, and the SDK reports it as before.
 */
import { readRequestBody } from "@modelcontextprotocol/server";
import { MAX_REQUEST_BODY_BYTES } from "../mcp/handler";

export async function isBatchRequest(request: Request): Promise<boolean> {
  if (request.method.toUpperCase() !== "POST") {
    return false;
  }
  try {
    const body = await readRequestBody(request.clone(), MAX_REQUEST_BODY_BYTES);
    return !body.tooLarge && Array.isArray(JSON.parse(body.text));
  } catch {
    return false;
  }
}
