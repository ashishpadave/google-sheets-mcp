# Operator access path: proof

**Status: access path proven on the test Worker on 2026-12-24,** and the Cloudflare permission it needs is established by test (section 5). Issue [#64](https://github.com/ashishpadave/google-sheets-mcp/issues/64); design in [ADR-006](../architecture/decisions/ADR-006-operator-journal-recovery.md).

Request signing, `journal list` and `journal inspect` were built afterwards: see [Journal administration](journal-administration.md). They were later verified on the test Worker.

## 1. What exists

| Part | Purpose |
|---|---|
| [`JournalAdmin`](../../src/coordinator/journal-admin.ts) | RPC-only entrypoint. The proof uses its one unsigned method, `target`, which returns the write coordinator's object ID and works without the Worker's secrets |
| [`admin/wrangler.test-worker.jsonc`](../../admin/wrangler.test-worker.jsonc) | Local-only remote service bindings to `google-sheets-crm-mcp-journal-test` |
| [`scripts/prove-journal-access.mjs`](../../scripts/prove-journal-access.mjs) | Runs the proof. Read-only |

## 2. Results (2026-12-24)

Windows 11, Node 24.24.0, Wrangler 4.176.2, using a `wrangler login` session.

### After deploying `JournalAdmin`

The owner [approved](https://github.com/ashishpadave/google-sheets-mcp/pull/65#issuecomment-8031296916) one deployment of commit `0b4b468`. It created version `b191b641-e0b1-4103-a206-bb4aa564d740`.

| Check | Observed |
|---|---|
| The tunnel reaches the deployed Worker | **Passed.** `/health` returned `200 {"status":"ok"}` |
| `JournalAdmin.target()` answers over RPC | **Passed.** It returned the object ID `c9947c82…9b7abc` |
| Local guard, expected ID | **Passed.** It equals the ID [read from Cloudflare's management API](https://github.com/ashishpadave/google-sheets-mcp/pull/65#issuecomment-8031532385) |
| Local guard, one digit changed | **Stopped as intended:** `TARGET_MISMATCH`, no further call, exit code 3 |
| `JournalAdmin` has no `fetch` handler | **Passed.** The runtime answered `Handler does not export a fetch() function.` |

The last check failed in the first run, because of the script and not the Worker. It expected `fetch` to throw, but the tunnel returns the runtime's error as HTTP 500. The script now requires exactly that error. The Worker's live log showed the same exception for the `JournalAdmin` entrypoint.

**Side effects of the deployment and proof:** one new version of the test Worker. Its secrets are still deleted, its public address still returns 404, and its namespace still holds one object, with the same ID and stored data. The demonstration Worker's deployment list did not change. The journal's content cannot be read yet, so it was not compared.

### Before deployment

| Check | Observed |
|---|---|
| `getPlatformProxy` reaches the deployed Worker | **Passed.** `/health` on its default export returned `200 {"status":"ok"}`, although its public `workers.dev` address is off |
| `JournalAdmin.target()` | **Failed, as expected:** `internal error; reference = …`. The deployed version does not have the entrypoint |
| Local target guard, no `fetch` handler | Not shown. They need an answer from `target()` |
| The test Worker is unchanged | **Passed**, checked after two runs: `wrangler deployments list --json` was identical before and after |
| The temporary proxy leaves no Worker behind | **Passed**, checked after two runs: `google-sheets-crm-mcp-journal-admin` did not exist before or after |
| The local configuration cannot be deployed by mistake | **Passed:** `wrangler deploy --dry-run` fails, because there is no entry point |

A missing entrypoint gives only an opaque `internal error`. The operator tool should tell the operator to check that the deployed version includes `JournalAdmin`.

## 3. Run the proof

```sh
node scripts/prove-journal-access.mjs EXPECTED_OBJECT_ID
```

Take the expected ID from the namespace's object list, in the Cloudflare dashboard or its management API, not from this tool. All four checks must pass, and the exit code must be 0.

**The target guard is local.** The tool compares the ID that the Worker returns with the expected one. If they differ, it prints `TARGET_MISMATCH`, makes no further call and exits with code 3. To show this, run the proof again with one digit of the expected ID changed. This does **not** show the Worker refusing anything: `target` takes no input. The Durable Object refuses a signed request for another object. That is tested locally, not yet on the deployed Worker.

## 4. Deploy the entrypoint to the test Worker (requires approval)

Done once, on 2026-12-24. Every further deployment needs its own approval.

**Do not use `wrangler deploy --name`.** `wrangler.jsonc` sets `workers_dev` to `true`, so that would turn the test Worker's public address back on. Generate a configuration with it off, in the git-ignored `.wrangler` folder:

```sh
sed -e 's/"name": "google-sheets-crm-mcp"/"name": "google-sheets-crm-mcp-journal-test"/' \
    -e 's/"workers_dev": true/"workers_dev": false/' \
    -e 's#"src/index.ts"#"../src/index.ts"#' \
    -e 's#"./node_modules#"../node_modules#' wrangler.jsonc > .wrangler/journal-test.jsonc
grep -E '"(name|workers_dev)"' .wrangler/journal-test.jsonc   # must show the test name and false
npx wrangler deploy --dry-run --config .wrangler/journal-test.jsonc
npx wrangler deploy --config .wrangler/journal-test.jsonc     # the step that needs approval
```

The dry run passed. The deployment keeps the stored variables (`keep_vars`), and the binding, class and migration are unchanged. It does not restore the deleted secrets or write to the journal. **Do not roll it back:** an older version may bring the secrets back ([why](journal-persistence-verification.md#5-isolation-and-cleanup)).

## 5. Cloudflare permission

**Use an API token with only *Workers Scripts: Edit* on the account.** Of the permissions tested, it is the only one that works.

The owner ran the proof on 2026-12-24 with restricted account API tokens, on Node 23.11.0:

| Token | Result |
|---|---|
| Entire account, *Workers Scripts: Edit* (shown as *Write* in the token summary) | **Passed**, all four checks |
| The same token, changed to *Workers Scripts: Read* | **Refused** while starting the tunnel: `No access to the specified resource`, exit code 1 |
| Only the test Worker, *Individual Workers: Editor* | **Refused** at the same request, with the same message |

**Why a token for one Worker is refused.** Wrangler first uploads a temporary proxy under its own name, `google-sheets-crm-mcp-journal-admin`, which such a token does not cover.

**Not tested:** the newer account-wide *Workers* permission (*Editor*, *Admin* and two read-only levels). Cloudflare marks *Workers Scripts* as *Legacy*, so repeat this test if it is withdrawn. Giving the proxy the test Worker's own name might make a single-Worker token work. That was not tried, because the proxy could then get that Worker's secrets.

**Security implication.** This permission covers every Worker in the account, so the token can also deploy code to the demonstration Worker. ADR-006 accepts this: signatures will identify the operator, but cannot stop an account administrator. Give the token a short expiry and delete it after use.

### Run the proof with a token

Paste this as one line in PowerShell, from the repository root, with your own values for the two placeholders. It asks for the token without displaying it, and clears it afterwards. Without `token set: True`, Wrangler would use your normal login, and the result would say nothing about the token.

```powershell
& { try { $t = Read-Host "API token" -AsSecureString; $env:CLOUDFLARE_API_TOKEN = [Net.NetworkCredential]::new("", $t).Password; $env:CLOUDFLARE_ACCOUNT_ID = "ACCOUNT_ID"; "token set: $([bool]$env:CLOUDFLARE_API_TOKEN)"; if ($env:CLOUDFLARE_API_TOKEN) { node scripts/prove-journal-access.mjs EXPECTED_OBJECT_ID; "exit code: $LASTEXITCODE" } } finally { Remove-Item Env:CLOUDFLARE_API_TOKEN, Env:CLOUDFLARE_ACCOUNT_ID -ErrorAction SilentlyContinue } }
```

Wrangler's errors can include the account ID. Remove it before sharing them.
