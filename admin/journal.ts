/**
 * The local operator tool (ADR-006). Run it from this repository:
 *
 *   node admin/journal.ts list --env test
 *
 * See docs/deployment/journal-administration.md. While it runs, Wrangler
 * keeps a temporary proxy on Cloudflare's preview service.
 *
 * Exit codes: 0 done, 1 refused or failed, 2 wrong usage, 3 the deployed
 * object is not the expected one.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { getPlatformProxy } from "wrangler";
import { type AdminConnection, ENVIRONMENTS, runCli } from "./cli.ts";

const code = await runCli(process.argv.slice(2), {
  home:
    process.env["JOURNAL_OPERATOR_HOME"] ??
    join(homedir(), ".google-sheets-crm-journal"),
  connect: async (environment) => {
    const proxy = await getPlatformProxy<{ JOURNAL_ADMIN: AdminConnection }>({
      configPath: fileURLToPath(
        new URL(ENVIRONMENTS[environment], import.meta.url),
      ),
      envFiles: [],
      persist: false,
    });
    const admin = proxy.env.JOURNAL_ADMIN;
    return {
      target: () => admin.target(),
      list: (request) => admin.list(request),
      inspect: (request) => admin.inspect(request),
      close: () => proxy.dispose(),
    };
  },
  readPassphrase,
  out: (line) => console.log(line),
  err: (line) => console.error(line),
});
process.exit(code);

/** Reads a line from the terminal without showing it. */
function readPassphrase(prompt: string): Promise<string> {
  const { stdin, stderr } = process;
  if (!stdin.isTTY) {
    console.error(
      "Run this in a terminal: the passphrase is typed, not piped.",
    );
    process.exit(2);
  }
  stderr.write(prompt);
  stdin.setRawMode(true);
  stdin.setEncoding("utf8");
  stdin.resume();
  return new Promise((resolve) => {
    let typed = "";
    const finish = () => {
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      stderr.write("\n");
    };
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === "\r" || char === "\n") {
          finish();
          resolve(typed);
          return;
        }
        if (char === "\u0003") {
          finish();
          process.exit(130);
        }
        if (char === "\u007f" || char === "\b") {
          typed = [...typed].slice(0, -1).join("");
        } else if (char >= " ") {
          typed += char;
        }
      }
    };
    stdin.on("data", onData);
  });
}
