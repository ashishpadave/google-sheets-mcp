/** Signs administrative requests in workerd with the key made for this run. */
import { inject } from "vitest";
import {
  fromBase64Url,
  type SignedRequest,
  sha256Hex,
  signedBytes,
  toBase64Url,
} from "../../src/application/journal-admin/signing-format";

declare module "vitest" {
  interface ProvidedContext {
    operator: {
      operatorId: string;
      publicKey: string;
      privateKey: string;
      nodeSigned: { target: string; signedAt: string; request: SignedRequest };
    };
  }
}

export const testOperator = inject("operator");

export interface Signer {
  readonly publicKey: string;
  readonly sign: (statement: unknown) => Promise<SignedRequest>;
}

function bytes(text: string): Uint8Array<ArrayBuffer> {
  const decoded = fromBase64Url(text);
  if (decoded === null) {
    throw new Error("not base64url");
  }
  return decoded;
}

function signer(publicKey: string, privateKey: CryptoKey): Signer {
  return {
    publicKey,
    sign: async (statement) => {
      const text =
        typeof statement === "string" ? statement : JSON.stringify(statement);
      return {
        key_id: await sha256Hex(bytes(publicKey)),
        statement: text,
        signature: toBase64Url(
          new Uint8Array(
            await crypto.subtle.sign("Ed25519", privateKey, signedBytes(text)),
          ),
        ),
      };
    },
  };
}

/** The operator enrolled in the unit-test Worker. */
export async function enrolledSigner(): Promise<Signer> {
  const key = await crypto.subtle.importKey(
    "pkcs8",
    bytes(testOperator.privateKey),
    "Ed25519",
    false,
    ["sign"],
  );
  return signer(testOperator.publicKey, key);
}

/** A new key that nobody has enrolled. */
export async function newSigner(): Promise<Signer> {
  const pair = (await crypto.subtle.generateKey("Ed25519", true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const raw = (await crypto.subtle.exportKey(
    "raw",
    pair.publicKey,
  )) as ArrayBuffer;
  return signer(toBase64Url(new Uint8Array(raw)), pair.privateKey);
}

/** A valid statement; `overrides` replaces or adds fields. */
export function statement(
  command: string,
  target: string,
  params: Record<string, unknown> = {},
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    command,
    target,
    request_id: crypto.randomUUID(),
    issued_at: new Date().toISOString(),
    params,
    ...overrides,
  };
}
