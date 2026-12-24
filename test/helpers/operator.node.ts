/**
 * An operator key for one test run, made and used by the real tool code in
 * Node.js. Tests that run in workerd receive it through `provide`.
 */
import {
  createKeyFile,
  openKeyFile,
  signRequest,
} from "../../admin/operator-key.ts";

export async function createTestOperator() {
  const passphrase = "synthetic test passphrase";
  const file = createKeyFile(passphrase);
  const key = await openKeyFile(JSON.stringify(file), passphrase);
  const target = "ab".repeat(32);
  const signedAt = new Date().toISOString();
  return {
    operatorId: "test-operator",
    publicKey: key.publicKey,
    privateKey: key.privateKey
      .export({ format: "der", type: "pkcs8" })
      .toString("base64url"),
    /** A request signed in Node.js, to be verified in workerd. */
    nodeSigned: {
      target,
      signedAt,
      request: signRequest(key, "list", target, {}, new Date(signedAt)),
    },
  };
}

export type TestOperator = Awaited<ReturnType<typeof createTestOperator>>;
