/**
 * The operator's Ed25519 key and request signing (ADR-006).
 *
 * The private key exists unencrypted only in this process's memory. On disk
 * it is encrypted with AES-256-GCM under a key derived from the operator's
 * passphrase with scrypt. The file belongs outside the repository.
 */
import {
  createCipheriv,
  createDecipheriv,
  createPrivateKey,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
  randomUUID,
  scryptSync,
  sign,
} from "node:crypto";
import {
  type AdminCommand,
  fromBase64Url,
  type SignedRequest,
  sha256Hex,
  signedBytes,
  toBase64Url,
} from "../src/application/journal-admin/signing-format.ts";

export const MIN_PASSPHRASE_LENGTH = 12;

// Fixed by the file's version. OWASP's recommended scrypt strength; 128 MiB.
const SCRYPT = { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };
const TAG_BYTES = 16;

/** The stored key. All binary values are unpadded base64url. */
export interface KeyFile {
  readonly version: 1;
  /** Raw public key, as enrolled. Authenticated by the encryption. */
  readonly public_key: string;
  readonly salt: string;
  readonly iv: string;
  /** Encrypted PKCS#8 private key, followed by the GCM tag. */
  readonly ciphertext: string;
}

export interface OperatorKey {
  readonly publicKey: string;
  readonly keyId: string;
  readonly privateKey: KeyObject;
}

/** The wrong passphrase, or a file that is not an intact key file. */
export class KeyFileError extends Error {
  constructor() {
    super("The passphrase is wrong or the key file is damaged.");
  }
}

/** Creates a key pair and returns its encrypted file content. */
export function createKeyFile(passphrase: string): KeyFile {
  const pair = generateKeyPairSync("ed25519");
  const publicKey = String(pair.publicKey.export({ format: "jwk" })["x"]);
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", derive(passphrase, salt), iv);
  cipher.setAAD(Buffer.from(publicKey));
  const ciphertext = Buffer.concat([
    cipher.update(pair.privateKey.export({ format: "der", type: "pkcs8" })),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  return {
    version: 1,
    public_key: publicKey,
    salt: toBase64Url(salt),
    iv: toBase64Url(iv),
    ciphertext: toBase64Url(ciphertext),
  };
}

/** Decrypts a key file. Throws `KeyFileError`. */
export async function openKeyFile(
  text: string,
  passphrase: string,
): Promise<OperatorKey> {
  try {
    const file = JSON.parse(text) as KeyFile;
    if (file.version !== 1) {
      throw new KeyFileError();
    }
    const ciphertext = decode(file.ciphertext);
    const decipher = createDecipheriv(
      "aes-256-gcm",
      derive(passphrase, decode(file.salt)),
      decode(file.iv),
      { authTagLength: TAG_BYTES },
    );
    decipher.setAAD(Buffer.from(file.public_key));
    decipher.setAuthTag(ciphertext.subarray(-TAG_BYTES));
    const der = Buffer.concat([
      decipher.update(ciphertext.subarray(0, -TAG_BYTES)),
      decipher.final(),
    ]);
    return {
      publicKey: file.public_key,
      keyId: await keyId(file.public_key),
      privateKey: createPrivateKey({ key: der, format: "der", type: "pkcs8" }),
    };
  } catch {
    // The original error could describe the key, so it is discarded.
    throw new KeyFileError();
  }
}

export function keyId(publicKey: string): Promise<string> {
  return sha256Hex(decode(publicKey));
}

/** Signs one request. Each has a new ID and is valid for five minutes. */
export function signRequest(
  key: Pick<OperatorKey, "keyId" | "privateKey">,
  command: AdminCommand,
  target: string,
  params: Readonly<Record<string, string>>,
  now: Date = new Date(),
): SignedRequest {
  const statement = JSON.stringify({
    command,
    target,
    request_id: randomUUID(),
    issued_at: now.toISOString(),
    params,
  });
  return {
    key_id: key.keyId,
    statement,
    signature: toBase64Url(sign(null, signedBytes(statement), key.privateKey)),
  };
}

function derive(passphrase: string, salt: Uint8Array): Buffer {
  return scryptSync(passphrase.normalize("NFC"), salt, 32, SCRYPT);
}

function decode(text: string): Uint8Array<ArrayBuffer> {
  const bytes = fromBase64Url(text);
  if (bytes === null) {
    throw new KeyFileError();
  }
  return bytes;
}
