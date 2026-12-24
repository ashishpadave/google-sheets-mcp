/**
 * The format of a signed administrative request (ADR-006; design, section 2).
 *
 * Shared by the Durable Object, which verifies requests, and by the local
 * operator tool in `admin/`, which signs them. Node.js runs this file
 * directly for the tool, so it must import nothing and use only APIs that
 * both runtimes have.
 */

/** Signed ahead of every statement, so a signature has no other use. */
export const SIGNING_CONTEXT = "google-sheets-crm-journal-admin/v1";

/** Largest request accepted, in bytes of UTF-8. */
export const MAX_REQUEST_BYTES = 16 * 1024;

/** How far `issued_at` may be from the object's clock, either way. */
export const REQUEST_WINDOW_MS = 5 * 60 * 1000;

/** The commands that exist. `resolve` and `export` are not implemented. */
export type AdminCommand = "list" | "inspect";

export interface SignedRequest {
  /** SHA-256 of the raw public key, 64 lowercase hexadecimal digits. */
  readonly key_id: string;
  /** The exact JSON text that was signed. */
  readonly statement: string;
  /** Ed25519 signature, unpadded base64url. */
  readonly signature: string;
}

/** The bytes a signature covers: the context, a line feed, the statement. */
export function signedBytes(statement: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(`${SIGNING_CONTEXT}\n${statement}`);
}

export function toBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

/** Decodes canonical unpadded base64url; `null` for any other text. */
export function fromBase64Url(text: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) {
    return null;
  }
  let binary: string;
  try {
    binary = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
  } catch {
    return null;
  }
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return toBase64Url(bytes) === text ? bytes : null;
}

export async function sha256Hex(
  bytes: Uint8Array<ArrayBuffer>,
): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}
