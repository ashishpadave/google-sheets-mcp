/**
 * Proves the ADR-006 access path against the isolated test Worker (issue #64):
 *
 *   node scripts/prove-journal-access.mjs <expected-object-id>
 *
 * Read-only: it calls GET /health and the unsigned `target` method. Neither
 * touches the journal, the worksheet or the deployment. While it runs,
 * Wrangler keeps a temporary proxy on Cloudflare's preview service.
 *
 * It needs a Wrangler login, or CLOUDFLARE_API_TOKEN and
 * CLOUDFLARE_ACCOUNT_ID. Get the expected ID from somewhere other than this
 * path, such as the namespace's object list in the Cloudflare dashboard.
 */
import { fileURLToPath } from "node:url";
import { getPlatformProxy } from "wrangler";

const OBJECT_ID = /^[0-9a-f]{64}$/;
const CALL_TIMEOUT_MS = 10_000;

const expected = process.argv[2] ?? "";
if (!OBJECT_ID.test(expected)) {
  console.error("Usage: prove-journal-access.mjs <64-hex-digit object ID>");
  process.exit(2);
}

/** Refuses to go on unless the deployed object is the expected one. */
function requireTarget(actual, wanted) {
  if (actual !== wanted) {
    throw new Error("TARGET_MISMATCH: refusing to continue");
  }
}

function withTimeout(promise) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("timed out")), CALL_TIMEOUT_MS);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

let failed = 0;
async function check(name, run) {
  try {
    console.log(`PASS  ${name}: ${await withTimeout(run())}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL  ${name}: ${error?.message ?? error}`);
  }
}

const proxy = await getPlatformProxy({
  configPath: fileURLToPath(
    new URL("../admin/wrangler.test-worker.jsonc", import.meta.url),
  ),
  envFiles: [],
  persist: false,
});
try {
  const { JOURNAL_ADMIN, PUBLIC_WORKER } = proxy.env;
  let target;
  /** Later checks prove nothing unless the entrypoint answered. */
  const requireAnswer = () => {
    if (target === undefined) {
      throw new Error("not shown, because target() did not answer");
    }
  };

  await check("the tunnel reaches the deployed Worker", async () => {
    const response = await PUBLIC_WORKER.fetch("https://worker/health");
    const body = await response.text();
    if (response.status !== 200) {
      throw new Error(`/health returned ${response.status}`);
    }
    return `/health returned 200 ${body}`;
  });

  await check("JournalAdmin.target() answers over RPC", async () => {
    const result = await JOURNAL_ADMIN.target();
    if (!result.ok) {
      throw new Error(result.code);
    }
    target = result.target;
    return target;
  });

  await check("the expected target is accepted", async () => {
    requireAnswer();
    requireTarget(target, expected);
    return "IDs match";
  });

  await check("a mismatched target is refused", async () => {
    requireAnswer();
    const other = (target[0] === "0" ? "1" : "0") + target.slice(1);
    let refusal;
    try {
      requireTarget(target, other);
    } catch (error) {
      refusal = error.message;
    }
    if (refusal === undefined) {
      throw new Error("the mismatch was accepted");
    }
    return refusal;
  });

  await check("JournalAdmin has no fetch handler", async () => {
    requireAnswer();
    let response;
    try {
      response = await JOURNAL_ADMIN.fetch("https://worker/health");
    } catch (error) {
      return `refused: ${error?.message ?? error}`;
    }
    throw new Error(`fetch returned ${response.status}`);
  });
} finally {
  await proxy.dispose();
}
console.log(failed === 0 ? "Proof passed." : `Proof failed: ${failed} checks.`);
process.exit(failed === 0 ? 0 : 1);
