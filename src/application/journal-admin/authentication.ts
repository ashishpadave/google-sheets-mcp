/**
 * Authentication of administrative requests (ADR-006; design, section 2).
 *
 * Runs inside the write coordinator Durable Object, so nothing in front of
 * it (the entrypoint, the public Worker, another Worker bound to the class)
 * can act without an enrolled operator's key. The MCP bearer token has no
 * part in it.
 */
import { z } from "zod";
import { utcTimestampSchema } from "../../domain/contacts";
import { journalUuidSchema, sha256HexSchema } from "../../domain/journal";
import {
  type AdminCommand,
  fromBase64Url,
  MAX_REQUEST_BYTES,
  REQUEST_WINDOW_MS,
  sha256Hex,
  signedBytes,
} from "./signing-format";

const PUBLIC_KEY_BYTES = 32;
const SIGNATURE_BYTES = 64;

/**
 * Enrolled operators, as in the `JOURNAL_OPERATORS` variable. The ID is a
 * pseudonym: its characters rule out an email address, because the variable
 * is in a tracked file.
 */
const operatorsSchema = z
  .array(
    z.strictObject({
      operator_id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
      public_key: z
        .string()
        .refine((key) => fromBase64Url(key)?.length === PUBLIC_KEY_BYTES),
    }),
  )
  .min(1)
  .max(50)
  .refine(
    (list) => new Set(list.map((o) => o.operator_id)).size === list.length,
  )
  .refine(
    (list) => new Set(list.map((o) => o.public_key)).size === list.length,
  );

interface Operator {
  readonly operatorId: string;
  readonly publicKey: Uint8Array<ArrayBuffer>;
}

/** Operators by `key_id`, or `null` if the list is absent, empty or invalid. */
export async function loadOperators(
  value: unknown,
): Promise<Map<string, Operator> | null> {
  const parsed = operatorsSchema.safeParse(value);
  if (!parsed.success) {
    return null;
  }
  const operators = new Map<string, Operator>();
  for (const { operator_id, public_key } of parsed.data) {
    const publicKey = fromBase64Url(public_key);
    if (publicKey === null) {
      return null;
    }
    operators.set(await sha256Hex(publicKey), {
      operatorId: operator_id,
      publicKey,
    });
  }
  return operators;
}

const requestSchema = z.strictObject({
  key_id: sha256HexSchema,
  statement: z.string(),
  signature: z
    .string()
    .refine((text) => fromBase64Url(text)?.length === SIGNATURE_BYTES),
});

const statementBase = {
  target: z.string(),
  request_id: journalUuidSchema,
  issued_at: utcTimestampSchema,
};

const statementSchema = z.discriminatedUnion("command", [
  z.strictObject({
    ...statementBase,
    command: z.literal("list"),
    params: z.strictObject({}),
  }),
  z.strictObject({
    ...statementBase,
    command: z.literal("inspect"),
    params: z.strictObject({ operation_id: journalUuidSchema }),
  }),
]);

type Statement = z.infer<typeof statementSchema>;

/** The verified inputs of command `C`. */
export type CommandParams<C extends AdminCommand> = Extract<
  Statement,
  { command: C }
>["params"];

export type AuthenticationFailure =
  | { readonly ok: false; readonly code: "ADMIN_DISABLED" | "UNAUTHORIZED" }
  | {
      readonly ok: false;
      readonly code: "INVALID_REQUEST";
      /** Names of the fields at fault. Never values. */
      readonly fields: readonly string[];
    };

export type Authentication<C extends AdminCommand> =
  | {
      readonly ok: true;
      readonly operatorId: string;
      readonly params: CommandParams<C>;
    }
  | (AuthenticationFailure & {
      /** Set once the signature has been verified. For the log only. */
      readonly operatorId: string | null;
    });

export interface AuthenticatorOptions {
  /** The `JOURNAL_OPERATORS` value, unvalidated. */
  readonly operators: unknown;
  /** This Durable Object's own ID. */
  readonly target: string;
  readonly now: () => Date;
}

export class RequestAuthenticator {
  readonly #options: AuthenticatorOptions;
  /**
   * Accepted requests, `key_id` and `request_id`, with the time each one
   * expires. In memory only, because reads must not change storage: after a
   * restart, a captured read could be repeated until it expires (design,
   * section 2). Only verified requests are added.
   */
  readonly #accepted = new Map<string, number>();

  constructor(options: AuthenticatorOptions) {
    this.#options = options;
  }

  /** Verifies `request` as `command`, the method that received it. */
  async authenticate<C extends AdminCommand>(
    command: C,
    request: unknown,
  ): Promise<Authentication<C>> {
    const operators = await loadOperators(this.#options.operators);
    if (operators === null) {
      return { ok: false, code: "ADMIN_DISABLED", operatorId: null };
    }

    const envelope = requestSchema.safeParse(request);
    if (!envelope.success) {
      return invalidRequest(envelope.error, null);
    }
    const { key_id, statement: text, signature } = envelope.data;
    const signed = signedBytes(text);
    if (signed.length + key_id.length + signature.length > MAX_REQUEST_BYTES) {
      return {
        ok: false,
        code: "INVALID_REQUEST",
        fields: ["statement"],
        operatorId: null,
      };
    }

    const operator = operators.get(key_id);
    if (
      operator === undefined ||
      !(await isSignatureValid(operator.publicKey, signature, signed))
    ) {
      return { ok: false, code: "UNAUTHORIZED", operatorId: null };
    }
    const { operatorId } = operator;

    // Only now is the statement's content looked at.
    let content: unknown;
    try {
      content = JSON.parse(text);
    } catch {
      return {
        ok: false,
        code: "INVALID_REQUEST",
        fields: ["statement"],
        operatorId,
      };
    }
    const parsed = statementSchema.safeParse(content);
    if (!parsed.success) {
      return invalidRequest(parsed.error, operatorId);
    }
    const statement = parsed.data;
    if (
      statement.command !== command ||
      statement.target !== this.#options.target ||
      !this.#accept(`${key_id}/${statement.request_id}`, statement.issued_at)
    ) {
      return { ok: false, code: "UNAUTHORIZED", operatorId };
    }
    // The command was checked above, so these are its parameters.
    const params = statement.params as CommandParams<C>;
    return { ok: true, operatorId, params };
  }

  /** True once per request, and only while the request is current. */
  #accept(id: string, issuedAt: string): boolean {
    const now = this.#options.now().getTime();
    const issued = Date.parse(issuedAt);
    if (Math.abs(now - issued) > REQUEST_WINDOW_MS) {
      return false;
    }
    for (const [accepted, expires] of this.#accepted) {
      if (expires < now) {
        this.#accepted.delete(accepted);
      }
    }
    if (this.#accepted.has(id)) {
      return false;
    }
    this.#accepted.set(id, issued + REQUEST_WINDOW_MS);
    return true;
  }
}

async function isSignatureValid(
  publicKey: Uint8Array<ArrayBuffer>,
  signature: string,
  signed: Uint8Array<ArrayBuffer>,
): Promise<boolean> {
  const signatureBytes = fromBase64Url(signature);
  if (signatureBytes === null) {
    return false;
  }
  try {
    const key = await crypto.subtle.importKey(
      "raw",
      publicKey,
      "Ed25519",
      false,
      ["verify"],
    );
    return await crypto.subtle.verify("Ed25519", key, signatureBytes, signed);
  } catch {
    // An enrolled key that is not a valid Ed25519 key verifies nothing.
    return false;
  }
}

/**
 * Names the fields at fault. An unknown field's own name is text from the
 * caller, so it is not repeated.
 */
function invalidRequest(error: z.ZodError, operatorId: string | null) {
  const fields = error.issues.map((issue) => {
    const path = issue.path.join(".");
    return issue.code === "unrecognized_keys"
      ? `${path === "" ? "" : `${path}.`}(unknown field)`
      : path || "request";
  });
  return {
    ok: false,
    code: "INVALID_REQUEST",
    fields: [...new Set(fields)],
    operatorId,
  } as const;
}
