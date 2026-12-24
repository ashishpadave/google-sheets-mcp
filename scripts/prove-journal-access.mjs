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
 *
 * Exit codes: 0 all checks passed, 1 a check failed, 2 wrong usage, 3 the
 * deployed object is not the expected one.
 */
import { fileURLToPath } from "node:url";
import { getPlatformProxy } from "wrangler";

const OBJECT_ID = /^[0-9a-f]{64}$/;
const CALL_TIMEOUT_MS = 10_000;
/** The Workers runtime's own error, which the tunnel returns as HTTP 500. */
const NO_FETCH_HANDLER = "Handler does not export a fetch() function.";

const expected = process.argv[2] ?? "";
if (!OBJECT_ID.test(expected)) {
  console.error("Usage: prove-journal-access.mjs <64-hex-digit object ID>");
  process.exit(2);
}

function withTimeout(promise) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("timed out")), CALL_TIMEOUT_MS);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

let failed = 0;
let mismatch = false;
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

  // A local comparison: `target` takes no input, so the Worker has nothing to
  // refuse. On a mismatch the tool stops here and calls nothing else.
  await check("local guard: the target is the expected one", async () => {
    requireAnswer();
    if (target !== expected) {
      mismatch = true;
      throw new Error("TARGET_MISMATCH: stopping, no further call is made");
    }
    return "IDs match";
  });

  if (!mismatch) {
    await check("JournalAdmin has no fetch handler", async () => {
      requireAnswer();
      const response = await JOURNAL_ADMIN.fetch("https://worker/health");
      const body = await response.text();
      if (response.status !== 500 || body !== NO_FETCH_HANDLER) {
        throw new Error(`fetch returned an unexpected ${response.status}`);
      }
      return `500 ${body}`;
    });
  }
} finally {
  await proxy.dispose();
}
console.log(failed === 0 ? "Proof passed." : `Proof failed: ${failed} checks.`);
process.exit(mismatch ? 3 : failed === 0 ? 0 : 1);
