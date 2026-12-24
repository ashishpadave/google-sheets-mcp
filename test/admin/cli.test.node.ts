/**
 * The local operator tool in Node.js: its key file, and its commands against
 * the real verification code in place of the deployed Worker.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AdminConnection, EXIT, runCli } from "../../admin/cli.ts";
import {
  createKeyFile,
  KeyFileError,
  openKeyFile,
} from "../../admin/operator-key.ts";
import { JournalAdministration } from "../../src/application/journal-admin/journal-administration.ts";
import type { JournalEntry } from "../../src/domain/journal/index.ts";

const PASSPHRASE = "synthetic test passphrase";
const TARGET = "ab".repeat(32);
const OPERATION_ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const ENTRY: JournalEntry = {
  operation_id: OPERATION_ID,
  operation_type: "add",
  status: "UNRESOLVED",
  contact_id: OPERATION_ID,
  idempotency_key: OPERATION_ID,
  payload_hash: "0".repeat(64),
  created_at: "2026-12-24T10:00:00.000Z",
  updated_at: "2026-12-24T10:00:01.000Z",
  attempt_count: 1,
  observations: [],
  resolution: null,
};

let home: string;
let out: string[];
let err: string[];
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "journal-operator-"));
  out = [];
  err = [];
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

/** A stand-in for the deployed Worker, with this operator enrolled. */
function worker(
  publicKey: string,
  overrides: Partial<AdminConnection> = {},
): AdminConnection {
  const administration = new JournalAdministration({
    journal: {
      scan: async () => ({ entries: [ENTRY], unreadableKeys: [] }),
      get: async (id) => (id === OPERATION_ID ? ENTRY : null),
    },
    openRepository: () => "CONFIGURATION_ERROR",
    operators: [{ operator_id: "alice", public_key: publicKey }],
    target: TARGET,
    log: () => undefined,
  });
  return {
    target: vi.fn(async () => ({ ok: true as const, target: TARGET })),
    list: vi.fn((request) => administration.list(request)),
    inspect: vi.fn((request) => administration.inspect(request)),
    close: vi.fn(async () => undefined),
    ...overrides,
  };
}

function run(
  argv: string[],
  options: {
    connection?: AdminConnection;
    passphrases?: string[];
    folder?: string;
    timeoutMs?: number;
  } = {},
) {
  const passphrases = [...(options.passphrases ?? [PASSPHRASE])];
  return runCli(argv, {
    home: options.folder ?? home,
    connect: async () => {
      if (options.connection === undefined) {
        throw new Error("no network in tests");
      }
      return options.connection;
    },
    readPassphrase: async () => passphrases.shift() ?? "",
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    ...(options.timeoutMs === undefined
      ? {}
      : { timeoutMs: options.timeoutMs }),
  });
}

/** Enrols a key in `home`; returns its public key. */
function enrol(target = TARGET): string {
  const file = createKeyFile(PASSPHRASE);
  writeFileSync(join(home, "operator-key.json"), JSON.stringify(file));
  // With the byte order mark that Windows PowerShell can add.
  writeFileSync(
    join(home, "targets.json"),
    `\uFEFF${JSON.stringify({ test: target })}`,
  );
  return file.public_key;
}

describe("key file", () => {
  it("opens with its passphrase only", async () => {
    const text = JSON.stringify(createKeyFile(PASSPHRASE));

    const key = await openKeyFile(text, PASSPHRASE);
    expect(key.keyId).toMatch(/^[0-9a-f]{64}$/);
    await expect(openKeyFile(text, `${PASSPHRASE}x`)).rejects.toThrow(
      KeyFileError,
    );
  });

  it("detects a replaced public key and text that is not a key file", async () => {
    const file = createKeyFile(PASSPHRASE);
    const other = createKeyFile(PASSPHRASE);

    for (const text of [
      JSON.stringify({ ...file, public_key: other.public_key }),
      "{}",
      "not json",
    ]) {
      await expect(openKeyFile(text, PASSPHRASE)).rejects.toThrow(KeyFileError);
    }
  });
});

describe("keygen", () => {
  it("stores an encrypted key and prints only public values", async () => {
    const passphrases = [PASSPHRASE, PASSPHRASE];
    expect(await run(["keygen"], { passphrases })).toBe(EXIT.ok);

    const text = readFileSync(join(home, "operator-key.json"), "utf8");
    const key = await openKeyFile(text, PASSPHRASE);
    const secret = key.privateKey.export({ format: "jwk" })["d"] as string;
    expect(out.join("\n")).toContain(key.publicKey);
    expect(out.join("\n")).toContain(key.keyId);
    for (const shown of [text, ...out, ...err]) {
      expect(shown).not.toContain(secret);
      expect(shown).not.toContain(PASSPHRASE);
    }
  });

  it("never replaces an existing key", async () => {
    enrol();
    const before = readFileSync(join(home, "operator-key.json"), "utf8");

    expect(
      await run(["keygen"], { passphrases: [PASSPHRASE, PASSPHRASE] }),
    ).toBe(EXIT.failed);
    expect(readFileSync(join(home, "operator-key.json"), "utf8")).toBe(before);
  });

  it.each([
    ["short", ["short", "short"]],
    ["mistyped", [PASSPHRASE, "something else"]],
  ])("refuses a %s passphrase", async (_, passphrases) => {
    expect(await run(["keygen"], { passphrases })).toBe(EXIT.failed);
    expect(() => readFileSync(join(home, "operator-key.json"))).toThrow();
  });

  it("refuses a folder inside the repository", async () => {
    const folder = fileURLToPath(new URL("../../admin", import.meta.url));

    expect(await run(["keygen"], { folder })).toBe(EXIT.usage);
    expect(err.join()).toContain("outside the repository");
  });
});

describe("list and inspect", () => {
  it("signs requests that the server's verification accepts", async () => {
    const connection = worker(enrol());

    expect(await run(["list", "--env", "test"], { connection })).toBe(EXIT.ok);
    expect(out.join("\n")).toContain("Writes blocked: yes");
    expect(out.join("\n")).toContain(OPERATION_ID);
    expect(connection.close).toHaveBeenCalledOnce();
  });

  it("prints the server's result with --json", async () => {
    const connection = worker(enrol());
    const argv = ["inspect", OPERATION_ID, "--env", "test", "--json"];

    expect(await run(argv, { connection })).toBe(EXIT.ok);
    expect(JSON.parse(out.join("\n"))).toMatchObject({
      ok: true,
      entry: ENTRY,
      sheet_check: { state: "UNREADABLE" },
    });
  });

  it("stops at an unexpected target and sends no signed request", async () => {
    const connection = worker(enrol("cd".repeat(32)));

    expect(await run(["list", "--env", "test"], { connection })).toBe(
      EXIT.targetMismatch,
    );
    expect(connection.list).not.toHaveBeenCalled();
    expect(connection.close).toHaveBeenCalledOnce();
  });

  it("copies the result before closing, as Wrangler's handles then fail", async () => {
    const connection = worker(enrol());
    const { list } = connection;
    let revoke = () => {};
    connection.list = async (request) => {
      const handle = Proxy.revocable(await list(request), {});
      revoke = handle.revoke;
      return handle.proxy;
    };
    connection.close = async () => revoke();

    expect(await run(["list", "--env", "test"], { connection })).toBe(EXIT.ok);
    expect(out.join("\n")).toContain(OPERATION_ID);
  });

  it("explains a refusal", async () => {
    enrol();
    const connection = worker(createKeyFile(PASSPHRASE).public_key);

    expect(await run(["list", "--env", "test"], { connection })).toBe(
      EXIT.failed,
    );
    expect(err.join()).toContain("UNAUTHORIZED");
  });

  it.each<[string, () => Promise<never>]>([
    ["fails", () => Promise.reject(new Error("internal error"))],
    ["never settles", () => new Promise(() => undefined)],
  ])("explains a call that %s", async (_, list) => {
    const connection = worker(enrol(), { list });

    expect(
      await run(["list", "--env", "test"], { connection, timeoutMs: 50 }),
    ).toBe(EXIT.failed);
    expect(err.join()).toContain("No answer from the deployed Worker");
    expect(connection.close).toHaveBeenCalledOnce();
  });

  it("does not connect with the wrong passphrase or without a target", async () => {
    enrol();
    // `run` has no connection, so connecting would give another message.
    expect(
      await run(["list", "--env", "test"], { passphrases: ["wrong"] }),
    ).toBe(EXIT.failed);
    expect(err.join()).toContain("passphrase is wrong");

    rmSync(join(home, "targets.json"));
    expect(await run(["list", "--env", "test"])).toBe(EXIT.failed);
    expect(err.join()).toContain("expected object ID");
  });

  it.each([
    [[]],
    [["list"]],
    [["list", "--env", "production"]],
    [["list", "extra", "--env", "test"]],
    [["inspect", "--env", "test"]],
    [["inspect", "not-a-uuid", "--env", "test"]],
    [["resolve", OPERATION_ID, "--env", "test"]],
    [["export", "--env", "test"]],
    [["list", "--env", "test", "--passphrase", "x"]],
  ])("shows usage for %j", async (argv) => {
    expect(await run(argv)).toBe(EXIT.usage);
    expect(err.join()).toContain("Usage:");
  });
});
