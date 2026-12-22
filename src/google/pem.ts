/**
 * PEM decoding for the service-account private key.
 *
 * Google issues service-account keys as unencrypted PKCS#8 PEM
 * ("-----BEGIN PRIVATE KEY-----"). Only that form is accepted. Decoding uses
 * `atob`, a Web API, so no Node.js `Buffer` is needed.
 */

const PKCS8_PEM =
  /^-----BEGIN PRIVATE KEY-----\s*([A-Za-z0-9+/=\s]+?)\s*-----END PRIVATE KEY-----\s*$/;

/**
 * Returns the DER bytes of a PKCS#8 PEM private key, or `undefined` if the
 * text is not one. Accepts real line breaks and the two-character `\n`
 * sequences that appear when a PEM is pasted from a JSON string.
 */
export function decodePkcs8Pem(pem: string): Uint8Array | undefined {
  const normalized = pem.replaceAll("\\n", "\n").trim();
  const match = PKCS8_PEM.exec(normalized);
  const body = match?.[1]?.replace(/\s+/g, "");
  if (body === undefined || body.length === 0 || body.length % 4 !== 0) {
    return undefined;
  }
  let binary: string;
  try {
    binary = atob(body);
  } catch {
    return undefined;
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}
