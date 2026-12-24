/**
 * The operator tool's commands (ADR-006). `journal.ts` runs it; everything
 * outside the process is passed in, so tests need no network or terminal.
 */
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type {
  InspectJournalResult,
  ListJournalResult,
} from "../src/application/journal-admin/journal-administration.ts";
import type { SignedRequest } from "../src/application/journal-admin/signing-format.ts";
import {
  createKeyFile,
  KeyFileError,
  keyId,
  MIN_PASSPHRASE_LENGTH,
  openKeyFile,
  signRequest,
} from "./operator-key.ts";

/** Local configuration of each environment, beside this file. */
export const ENVIRONMENTS = { test: "wrangler.test-worker.jsonc" } as const;
export type Environment = keyof typeof ENVIRONMENTS;

type Unavailable = {
  ok: false;
  code: "CONFIGURATION_ERROR" | "INTERNAL_ERROR";
};

/** The deployed `JournalAdmin` entrypoint. */
export interface AdminConnection {
  target(): Promise<{ ok: true; target: string } | Unavailable>;
  list(request: SignedRequest): Promise<ListJournalResult | Unavailable>;
  inspect(request: SignedRequest): Promise<InspectJournalResult | Unavailable>;
  close(): Promise<void>;
}

export interface CliDependencies {
  /** The folder with the key file and `targets.json`. */
  readonly home: string;
  readonly connect: (environment: Environment) => Promise<AdminConnection>;
  readonly readPassphrase: (prompt: string) => Promise<string>;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  readonly timeoutMs?: number;
}

export const EXIT = { ok: 0, failed: 1, usage: 2, targetMismatch: 3 } as const;

const USAGE = `Usage:
  node admin/journal.ts keygen
  node admin/journal.ts list --env test [--json]
  node admin/journal.ts inspect <operation_id> --env test [--json]`;

const KEY_FILE = "operator-key.json";
const TARGETS_FILE = "targets.json";
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const OBJECT_ID = /^[0-9a-f]{64}$/;
const DEFAULT_TIMEOUT_MS = 60_000;

const ADVICE: Record<string, string> = {
  ADMIN_DISABLED: "No valid operator list is deployed. Enrol an operator.",
  UNAUTHORIZED:
    "The request was refused. Check that this key is enrolled and that this computer's clock is right.",
  INVALID_REQUEST:
    "The deployed Worker did not accept the request's format. Check that this checkout matches the deployment.",
  ENTRY_NOT_FOUND: "There is no such entry. Run list.",
  JOURNAL_UNREADABLE:
    "The stored entry fails validation. Stop: this needs a migration plan (ADR-004).",
  CONFIGURATION_ERROR: "The Worker's spreadsheet or worksheet is not set.",
  INTERNAL_ERROR: "Unexpected failure in the Worker. Nothing was changed.",
};

/** An expected failure, already worded for the operator. */
class CliError extends Error {
  readonly exitCode: number;
  constructor(message: string, exitCode: number = EXIT.failed) {
    super(message);
    this.exitCode = exitCode;
  }
}

/** Runs one command and returns the exit code. */
export async function runCli(
  argv: readonly string[],
  deps: CliDependencies,
): Promise<number> {
  try {
    const { values, positionals } = parse(argv);
    const [command, operationId] = positionals;
    if (command === "keygen" && positionals.length === 1) {
      await keygen(deps);
      return EXIT.ok;
    }
    if (values.env !== "test") {
      throw new CliError(USAGE, EXIT.usage);
    }
    if (command === "list" && positionals.length === 1) {
      const result = await call(values.env, deps, (connection, sign) =>
        connection.list(sign("list", {})),
      );
      report(result, values.json, deps, formatList);
      return EXIT.ok;
    }
    if (
      command === "inspect" &&
      positionals.length === 2 &&
      operationId !== undefined &&
      UUID.test(operationId)
    ) {
      const result = await call(values.env, deps, (connection, sign) =>
        connection.inspect(sign("inspect", { operation_id: operationId })),
      );
      report(result, values.json, deps, formatInspection);
      return EXIT.ok;
    }
    throw new CliError(USAGE, EXIT.usage);
  } catch (error) {
    if (error instanceof CliError || error instanceof KeyFileError) {
      deps.err(error.message);
      return error instanceof CliError ? error.exitCode : EXIT.failed;
    }
    throw error;
  }
}

function parse(argv: readonly string[]) {
  try {
    return parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        env: { type: "string" },
        json: { type: "boolean", default: false },
      },
    });
  } catch {
    throw new CliError(USAGE, EXIT.usage);
  }
}

async function keygen(deps: CliDependencies): Promise<void> {
  mkdirSync(deps.home, { recursive: true, mode: 0o700 });
  assertOutsideRepository(deps.home);
  const passphrase = await deps.readPassphrase("New passphrase: ");
  if (passphrase.length < MIN_PASSPHRASE_LENGTH) {
    throw new CliError(
      `The passphrase needs at least ${MIN_PASSPHRASE_LENGTH} characters.`,
    );
  }
  if ((await deps.readPassphrase("Repeat it: ")) !== passphrase) {
    throw new CliError("The two passphrases differ. No key was created.");
  }
  const file = createKeyFile(passphrase);
  const path = join(deps.home, KEY_FILE);
  try {
    // "wx": never replaces an existing key.
    writeFileSync(path, `${JSON.stringify(file, null, 2)}\n`, {
      flag: "wx",
      mode: 0o600,
    });
  } catch (error) {
    throw new CliError(
      (error as NodeJS.ErrnoException).code === "EEXIST"
        ? `${path} already exists. No key was created.`
        : `Could not write ${path}. No key was created.`,
    );
  }
  deps.out(`Private key (encrypted): ${path}`);
  deps.out(`Key ID: ${await keyId(file.public_key)}`);
  deps.out("Enrol this item in JOURNAL_OPERATORS, with a pseudonym as the ID:");
  deps.out(
    JSON.stringify({
      operator_id: "replace-with-pseudonym",
      public_key: file.public_key,
    }),
  );
}

type Sign = (
  command: "list" | "inspect",
  params: Readonly<Record<string, string>>,
) => SignedRequest;

/** Connects, confirms the target, and only then signs and sends. */
async function call<R>(
  environment: Environment,
  deps: CliDependencies,
  send: (connection: AdminConnection, sign: Sign) => Promise<R>,
): Promise<R> {
  assertOutsideRepository(deps.home);
  const expected = readTarget(deps.home, environment);
  const keyText = readLocalFile(join(deps.home, KEY_FILE), "Run keygen first.");
  const key = await openKeyFile(
    keyText,
    await deps.readPassphrase("Passphrase: "),
  );

  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let connection: AdminConnection;
  try {
    connection = await withTimeout(deps.connect(environment), timeoutMs);
  } catch (error) {
    throw new CliError(
      `Could not connect through Cloudflare: ${messageOf(error)}\nCheck the Wrangler login or token. It needs account-wide Workers Scripts: Edit.`,
    );
  }
  try {
    const target = await remote(connection.target(), timeoutMs);
    if (!target.ok) {
      throw new CliError(`${target.code}: ${ADVICE[target.code] ?? ""}`);
    }
    if (target.target !== expected) {
      throw new CliError(
        "TARGET_MISMATCH: the deployed object is not the expected one. Nothing was signed or sent.",
        EXIT.targetMismatch,
      );
    }
    return await remote(
      send(connection, (command, params) =>
        signRequest(key, command, expected, params),
      ),
      timeoutMs,
    );
  } finally {
    await connection.close();
  }
}

/**
 * Waits for a remote call and explains a call that never got an answer.
 * Wrangler's proxy returns a live handle that fails once the connection is
 * closed, so the answer, which is plain JSON, is copied here.
 */
async function remote<R>(answer: Promise<R>, timeoutMs: number): Promise<R> {
  try {
    const handle = await withTimeout(answer, timeoutMs);
    return JSON.parse(JSON.stringify(handle)) as R;
  } catch (error) {
    throw new CliError(
      `No answer from the deployed Worker: ${messageOf(error)}\nIts version may be older than this tool. This command only reads, so it is safe to run again.`,
    );
  }
}

function withTimeout<R>(promise: Promise<R>, ms: number): Promise<R> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timed out")), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function report<S extends { ok: true }>(
  result: S | { ok: false; code: string; fields?: readonly string[] },
  json: boolean,
  deps: CliDependencies,
  format: (result: S) => string[],
): void {
  if (!result.ok) {
    if (json) {
      deps.out(JSON.stringify(result, null, 2));
    }
    const fields = result.fields ? ` (${result.fields.join(", ")})` : "";
    throw new CliError(
      `${result.code}${fields}: ${ADVICE[result.code] ?? "Unknown result."}`,
    );
  }
  for (const line of json
    ? [JSON.stringify(result, null, 2)]
    : format(result)) {
    deps.out(line);
  }
}

function formatList(
  result: Extract<ListJournalResult, { ok: true }>,
): string[] {
  return [
    `Writes blocked: ${result.writes_blocked ? "yes" : "no"}`,
    `Open entries: ${result.entries.length}`,
    ...result.entries.map(
      (e) =>
        `  ${e.operation_id}  ${e.operation_type}  ${e.status}  created ${e.created_at}  updated ${e.updated_at}`,
    ),
    `Unreadable entries: ${result.unreadable_count}`,
    ...result.unreadable_keys.map((key) => `  ${key}`),
  ];
}

function formatInspection(
  result: Extract<InspectJournalResult, { ok: true }>,
): string[] {
  return [
    "Journal entry:",
    JSON.stringify(result.entry, null, 2),
    `Entry digest: ${result.entry_digest}`,
    "Sheet check:",
    JSON.stringify(result.sheet_check, null, 2),
  ];
}

function readTarget(home: string, environment: Environment): string {
  const path = join(home, TARGETS_FILE);
  const hint = `It must hold the expected object ID: {"${environment}": "<64 hex digits>"}`;
  let target: unknown;
  try {
    // Windows PowerShell can add a byte order mark.
    target = JSON.parse(readLocalFile(path, hint).replace(/^\uFEFF/, ""))?.[
      environment
    ];
  } catch (error) {
    if (error instanceof CliError) {
      throw error;
    }
  }
  if (typeof target !== "string" || !OBJECT_ID.test(target)) {
    throw new CliError(`${path} is not valid. ${hint}`);
  }
  return target;
}

function readLocalFile(path: string, hint: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    throw new CliError(`Could not read ${path}. ${hint}`);
  }
}

/** Refuses a folder in the repository, where a key could be committed. */
function assertOutsideRepository(home: string): void {
  let folder: string;
  try {
    folder = realpathSync(home);
  } catch {
    throw new CliError(`${home} does not exist. Run keygen first.`);
  }
  const root = realpathSync(dirname(dirname(fileURLToPath(import.meta.url))));
  const path = relative(root, folder);
  if (path === "" || (!path.startsWith("..") && !isAbsolute(path))) {
    throw new CliError(
      "The operator folder must be outside the repository.",
      EXIT.usage,
    );
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
