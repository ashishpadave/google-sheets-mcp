/**
 * Verifies all MCP tools on the deployed Worker (issue #55), through MCP
 * Inspector's CLI and Claude Code. Run it by hand, with approval, because it
 * adds one synthetic contact to the deployed worksheet and enhances it:
 *
 *   node scripts/verify-deployed-tools.mjs
 *
 * It asks for the bearer token without displaying it. The token goes to
 * Inspector as an argument and to Claude Code in an environment variable. It
 * is never printed or saved. The output holds check names, codes and counts
 * only: no token, no contact values. Existing contacts are only read.
 *
 * Any unexpected write result stops the run, so that no further write is sent.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const WORKER = "google-sheets-crm-mcp";
const DEPLOYED_URL = `https://${WORKER}.ashishpadave.workers.dev/mcp`;
/** For rehearsals against `wrangler dev`. No deployed logs are read then. */
const url = process.env.MCP_URL ?? DEPLOYED_URL;
const deployed = url === DEPLOYED_URL;
if (!deployed && new URL(url).hostname !== "127.0.0.1") {
  throw new Error("MCP_URL may only name a Worker on 127.0.0.1.");
}

const INSPECTOR = "@modelcontextprotocol/inspector";
const INSPECTOR_VERSION = "2.20.0";
const WRANGLER = fileURLToPath(
  new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url),
);
const TOOLS = ["add_contact", "enhance_contact", "search_contacts"];
const SERVER = "google-sheets-crm";
/**
 * The Worker admits a burst of 10 requests, then one per second. One Inspector
 * call makes five (initialize, initialized, GET, tools/list, tools/call), and
 * Claude Code makes more. `pace` keeps the run within that, so it takes about
 * a minute and a half.
 */
const BURST = 10;
const INSPECTOR_REQUESTS = 5;

const NEW_CONTACT = {
  name: "Demo Deployed Person",
  email: `demo.deployed.${Date.now()}@example.net`,
  company: "Synthetic Verify Ltd",
};
const PHONE = "+1 555 0147";
const NEW_COMPANY = "Synthetic Renamed Ltd";

/** A company in the synthetic seed. The new contact does not match it. */
const CLAUDE_QUERY = "Harbourlight";

const work = mkdtempSync(join(tmpdir(), "crm-verify-"));
const children = [];
const failures = [];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256 = (text) => createHash("sha256").update(text).digest("hex");

function report(name, passed, detail) {
  console.log(`${passed ? "PASS" : "FAIL"} | ${name} | ${detail}`);
  if (!passed) {
    failures.push(name);
  }
  return passed;
}

/** For steps that later writes depend on. */
function require_(name, passed, detail) {
  if (!report(name, passed, detail)) {
    throw new Error("Stopped: no further request is sent.");
  }
}

function readToken() {
  if (process.env.MCP_TOKEN) {
    return Promise.resolve(process.env.MCP_TOKEN);
  }
  if (!process.stdin.isTTY) {
    throw new Error(
      "Run this in a terminal, so that it can ask for the token.",
    );
  }
  process.stdout.write("Deployed bearer token (not displayed), then Enter: ");
  return new Promise((resolve, reject) => {
    let typed = "";
    process.stdin.setRawMode(true).setEncoding("utf8").resume();
    process.stdin.on("data", function onData(chunk) {
      for (const char of chunk) {
        if (char === "\u0003" || char === "\r" || char === "\n") {
          process.stdin.off("data", onData).setRawMode(false).pause();
          process.stdout.write("\n");
          if (char === "\u0003") {
            reject(new Error("Cancelled."));
          } else {
            resolve(typed.trim());
          }
          return;
        }
        typed =
          char === "\b" || char === "\u007f"
            ? typed.slice(0, -1)
            : typed + char;
      }
    });
  });
}

/** Runs a program without a shell and collects its output. */
function run(file, args, env = {}) {
  return new Promise((resolve, reject) => {
    const childEnv = { ...process.env, ...env };
    for (const [key, value] of Object.entries(childEnv)) {
      if (value === undefined) {
        delete childEnv[key];
      }
    }
    const child = spawn(file, args, {
      cwd: work,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (data) => {
      stdout += data;
    });
    child.stderr.on("data", (data) => {
      stderr += data;
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

async function status(authorization) {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(authorization && { authorization }),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  await response.body?.cancel();
  return response.status;
}

let permits = BURST;
let countedAt = Date.now();

async function pace(requests) {
  const refill = () => {
    const now = Date.now();
    permits = Math.min(BURST, permits + (now - countedAt) / 1_000);
    countedAt = now;
  };
  refill();
  if (permits < requests) {
    await sleep((requests - permits) * 1_000);
    refill();
  }
  permits -= requests;
}

let token;
let inspectorEntry;

async function inspect(...args) {
  for (let attempt = 1; ; attempt++) {
    await pace(INSPECTOR_REQUESTS);
    const { stdout, stderr } = await run(process.execPath, [
      inspectorEntry,
      "--cli",
      url,
      "--transport",
      "http",
      "--header",
      `Authorization: Bearer ${token}`,
      ...args,
    ]);
    // A 429 is sent before the request is processed, so repeating is safe.
    if (
      stdout.trim() === "" &&
      stderr.includes('"rate_limited"') &&
      attempt < 3
    ) {
      permits = 0;
      continue;
    }
    try {
      return JSON.parse(stdout);
    } catch {
      throw new Error("MCP Inspector returned no readable result.");
    }
  }
}

/** Calls a tool. `code` is the outcome, the tool error's code, or a fallback. */
async function call(tool, args) {
  const result = await inspect(
    "--method",
    "tools/call",
    "--tool-name",
    tool,
    ...Object.entries(args).flatMap(([key, value]) => [
      "--tool-arg",
      `${key}=${typeof value === "string" ? value : JSON.stringify(value)}`,
    ]),
  );
  if (!result.isError) {
    const data = result.structuredContent ?? {};
    return { code: data.outcome ?? "OK", data };
  }
  try {
    const { error } = JSON.parse(result.content[0].text);
    return { code: error.code, data: error };
  } catch {
    return { code: "INPUT_REJECTED", data: {} };
  }
}

/** Every contact: all synthetic emails contain "@example.". */
async function allContacts() {
  const { code, data } = await call("search_contacts", {
    query: "@example.",
    limit: 100,
  });
  if (code !== "OK") {
    throw new Error(`search_contacts failed with ${code}.`);
  }
  return data.contacts;
}

async function preview() {
  const { code, data } = await call("add_contact", {
    ...NEW_CONTACT,
    idempotency_key: randomUUID(),
  });
  const candidates = data.candidates ?? [];
  require_(
    "add_contact, same email with a new key",
    code === "DUPLICATE_CONTACT" && candidates.length === 1,
    `${code}, ${candidates.length} candidate`,
  );
  return {
    contact_id: candidates[0].contact.contact_id,
    expected_record_version: candidates[0].record_version,
  };
}

async function checkTools() {
  const listed = (await inspect("--method", "tools/list")).tools
    .map((t) => t.name)
    .sort();
  require_(
    "MCP Inspector connects; tools/list returns exactly the three tools",
    listed.join() === TOOLS.join(),
    listed.join(", "),
  );

  const before = await allContacts();
  report(
    "search_contacts, all contacts before",
    before.length > 0,
    `${before.length} contacts`,
  );

  const add = { ...NEW_CONTACT, idempotency_key: randomUUID() };
  const created = await call("add_contact", add);
  require_(
    "add_contact, new contact with a blank phone",
    created.code === "CREATED",
    created.code,
  );
  const replay = await call("add_contact", add);
  require_(
    "add_contact, same request again",
    replay.code === "IDEMPOTENT_REPLAY",
    replay.code,
  );

  let target = await preview();
  const fill = { ...target, fill_fields: { phone: PHONE } };
  const enhance = async (name, args, wanted, field) => {
    const { code, data } = await call("enhance_contact", args);
    const changed = data.changed_fields?.join();
    require_(
      `enhance_contact, ${name}`,
      code === wanted && changed === field,
      changed ? `${code}, changed: ${changed}` : code,
    );
  };
  await enhance("confirm missing", fill, "INPUT_REJECTED");
  await enhance("confirm false", { ...fill, confirm: false }, "INPUT_REJECTED");
  await enhance(
    "confirmed fill of the blank phone",
    { ...fill, confirm: true },
    "ENHANCED",
    "phone",
  );
  await enhance(
    "same preview again",
    { ...fill, confirm: true },
    "STALE_CONTACT",
  );

  target = await preview();
  const company = { company: NEW_COMPANY };
  await enhance(
    "fill of a populated field",
    { ...target, fill_fields: company, confirm: true },
    "FILL_TARGET_POPULATED",
  );
  const replace = { ...target, replace_fields: company, confirm: true };
  await enhance(
    "confirmed replacement of the company",
    replace,
    "ENHANCED",
    "company",
  );
  target = await preview();
  await enhance(
    "replacement with the same value",
    { ...replace, ...target },
    "NO_EFFECTIVE_CHANGES",
  );

  const after = await allContacts();
  const isNew = (contact) => contact.email === NEW_CONTACT.email;
  const added = after.filter(isNew);
  report(
    "search_contacts shows the new contact with both changes",
    added.length === 1 &&
      added[0].name === NEW_CONTACT.name &&
      added[0].phone === PHONE &&
      added[0].company === NEW_COMPANY,
    `${added.length} match`,
  );
  const others = after.filter((contact) => !isNew(contact));
  report(
    "No other contact changed",
    sha256(JSON.stringify(before)) === sha256(JSON.stringify(others)),
    `${before.length} before, ${after.length} after`,
  );
  return before.filter((c) => c.company.includes(CLAUDE_QUERY)).length;
}

async function checkClaudeCode(expected) {
  await pace(BURST);
  const config = join(work, "mcp.json");
  writeFileSync(
    config,
    JSON.stringify({
      mcpServers: {
        [SERVER]: {
          type: "http",
          url,
          // biome-ignore lint/suspicious/noTemplateCurlyInString: Claude Code expands it, so the file never holds the token.
          headers: { Authorization: "Bearer ${MCP_TOKEN}" },
        },
      },
    }),
  );
  const { stdout } = await run(
    "claude",
    [
      "-p",
      `Use the ${SERVER} search_contacts tool once, with the query "${CLAUDE_QUERY}". Reply with only the number of contacts found.`,
      "--mcp-config",
      config,
      "--strict-mcp-config",
      "--allowedTools",
      `mcp__${SERVER}__search_contacts`,
      "--output-format",
      "stream-json",
      "--verbose",
    ],
    { MCP_TOKEN: token, CLAUDECODE: undefined },
  );
  const events = stdout.split("\n").flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
  const init = events.find((e) => e.type === "system" && e.subtype === "init");
  const prefix = `mcp__${SERVER}__`;
  const found = (init?.tools ?? [])
    .filter((name) => name.startsWith(prefix))
    .map((name) => name.slice(prefix.length))
    .sort();
  const connection = init?.mcp_servers?.find((s) => s.name === SERVER)?.status;
  report(
    "Claude Code connects and discovers the three tools",
    connection === "connected" && found.join() === TOOLS.join(),
    `${connection ?? "no session"}; ${found.join(", ") || "no tools"}`,
  );
  const blocks = events.flatMap((e) =>
    Array.isArray(e.message?.content) ? e.message.content : [],
  );
  const uses = blocks.filter(
    (b) => b.type === "tool_use" && b.name === `${prefix}search_contacts`,
  );
  const result = blocks.find(
    (b) => b.type === "tool_result" && b.tool_use_id === uses[0]?.id,
  );
  const count = /"count":\s*(\d+)/.exec(
    JSON.stringify(result?.content ?? "").replaceAll("\\", ""),
  )?.[1];
  report(
    "Claude Code invokes search_contacts",
    result !== undefined && !result.is_error && count === String(expected),
    `${uses.length} call, ${count ?? "no"} contacts`,
  );
}

function startLogs() {
  const child = spawn(
    process.execPath,
    [WRANGLER, "tail", WORKER, "--format", "json"],
    {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, WRANGLER_HIDE_BANNER: "true" },
    },
  );
  children.push(child);
  const logs = { text: "" };
  child.stdout.on("data", (data) => {
    logs.text += data;
  });
  return logs;
}

/** Looks for private values. Prints category names and counts only. */
function checkLogs({ text }) {
  const seed = readFileSync(
    new URL("../docs/demo/synthetic-contacts.csv", import.meta.url),
    "utf8",
  )
    .split(/\r?\n/)
    .slice(1)
    .flatMap((row) => row.split(",").slice(1, 3));
  const contactValues = [
    ...Object.values(NEW_CONTACT),
    PHONE,
    NEW_COMPANY,
    CLAUDE_QUERY,
    ...seed.filter((value) => value.length > 5),
  ];
  const authorization = [
    ...text.matchAll(/"authorization":\s*"([^"]*)"/gi),
  ].map((m) => m[1]);
  const checks = {
    "bearer token": text.includes(token),
    "unredacted authorization header": authorization.some(
      (value) => value !== "REDACTED",
    ),
    "service account": /gserviceaccount|private_key|BEGIN [A-Z ]*PRIVATE/i.test(
      text,
    ),
    "Google access token": /ya29\./.test(text),
    "spreadsheet ID": /spreadsheets\/|"1[\w-]{43}"|\b1[\w-]{43}\b/.test(text),
    "contact values": contactValues.some((value) => text.includes(value)),
  };
  const found = Object.keys(checks).filter((name) => checks[name]);
  const outcomes = [...text.matchAll(/"outcome":\s*"(\w+)"/g)].map((m) => m[1]);
  report(
    "Deployed logs hold no private values",
    found.length === 0 && outcomes.length > 0,
    `${outcomes.length} events; found: ${found.join(", ") || "none"}`,
  );
  const cpu = [...text.matchAll(/"cpuTime":\s*(\d+)/g)].map((m) =>
    Number(m[1]),
  );
  const codes = [...text.matchAll(/\\"code\\":\\"(\w+)\\"/g)].map((m) => m[1]);
  const versions = new Set(
    [...text.matchAll(/"scriptVersion":\s*\{\s*"id":\s*"([\w-]+)"/g)].map(
      (m) => m[1],
    ),
  );
  console.log(`INFO | Log outcomes | ${[...new Set(outcomes)].join(", ")}`);
  console.log(`INFO | Logged error codes | ${codes.join(", ") || "none"}`);
  console.log(
    `INFO | Highest CPU time | ${cpu.length ? Math.max(...cpu) : "?"} ms`,
  );
  console.log(
    `INFO | Worker version | ${[...versions].join(", ") || "not reported"}`,
  );
}

function stop(child) {
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/T", "/F", "/PID", String(child.pid)], {
      stdio: "ignore",
    });
  } else {
    child.kill();
  }
}

try {
  token = await readToken();
  if (!/^[\w.~+/-]{32,}=*$/.test(token)) {
    throw new Error(
      "That is not a valid token: expected at least 32 characters.",
    );
  }
  const logs = deployed ? startLogs() : undefined;
  const logsFrom = deployed ? Date.now() : 0;
  console.log("Installing MCP Inspector in a temporary folder...");
  const install = spawnSync(
    `npm install --prefix "${work}" --ignore-scripts --no-audit --no-fund ${INSPECTOR}@${INSPECTOR_VERSION}`,
    { shell: true, stdio: "ignore", cwd: work },
  );
  if (install.status !== 0) {
    throw new Error("MCP Inspector could not be installed.");
  }
  const packageDir = join(work, "node_modules", INSPECTOR);
  const { bin } = JSON.parse(
    readFileSync(join(packageDir, "package.json"), "utf8"),
  );
  inspectorEntry = join(
    packageDir,
    typeof bin === "string" ? bin : Object.values(bin)[0],
  );
  const claude = await run("claude", ["--version"]);

  // `wrangler tail` needs a few seconds before it receives events.
  await sleep(Math.max(0, logsFrom + 8_000 - Date.now()));

  console.log("\n--- Results: safe to share ---");
  console.log(
    `INFO | Started | ${new Date().toISOString()}, ${deployed ? "deployed Worker" : "LOCAL REHEARSAL"}`,
  );
  console.log(
    `INFO | Versions | Node.js ${process.version}, MCP Inspector ${INSPECTOR_VERSION}, Claude Code ${claude.stdout.trim().split(" ")[0]}`,
  );
  const none = await status();
  report("No token", none === 401, `HTTP ${none}`);
  const wrong = await status(`Bearer ${randomBytes(32).toString("base64url")}`);
  report("Incorrect token", wrong === 401, `HTTP ${wrong}`);
  try {
    const matches = await checkTools();
    await checkClaudeCode(matches);
  } finally {
    if (logs) {
      await sleep(5_000);
      checkLogs(logs);
    }
  }
} catch (error) {
  failures.push("run");
  // Own messages only: another error's text could repeat an argument.
  const own =
    error instanceof Error && error.constructor === Error && !("code" in error);
  console.log(`FAIL | Run | ${own ? error.message : "unexpected error"}`);
} finally {
  children.forEach(stop);
  rmSync(work, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 200,
  });
}
console.log(
  failures.length === 0
    ? "RESULT | all checks passed"
    : `RESULT | ${failures.length} failed`,
);
console.log("--- End of results ---");
process.exit(failures.length === 0 ? 0 : 1);
