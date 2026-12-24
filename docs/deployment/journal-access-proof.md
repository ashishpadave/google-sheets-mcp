# Operator access path: proof

**Status: incomplete.** The connection to the deployed test Worker works. The call to `JournalAdmin` cannot be proven until that entrypoint is deployed to the test Worker, which needs the owner's approval. Issue [#64](https://github.com/ashishpadave/google-sheets-mcp/issues/64); design in [ADR-006](../architecture/decisions/ADR-006-operator-journal-recovery.md).

Request signing, `journal list` and `journal inspect` are not implemented. They wait for this proof.

## 1. What exists

| Part | Purpose |
|---|---|
| [`JournalAdmin`](../../src/coordinator/journal-admin.ts) | RPC-only entrypoint with one unsigned method, `target`. It returns the write coordinator's object ID and works without the Worker's secrets |
| [`admin/wrangler.test-worker.jsonc`](../../admin/wrangler.test-worker.jsonc) | Local-only remote service bindings to `google-sheets-crm-mcp-journal-test` |
| [`scripts/prove-journal-access.mjs`](../../scripts/prove-journal-access.mjs) | Runs the proof. Read-only |

## 2. Results before deployment (2026-12-24)

Windows 11, Node 24.24.0, Wrangler 4.176.2, using a `wrangler login` session.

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
node scripts/prove-journal-access.mjs <expected-object-id>
```

Take the expected ID from the namespace's object list, in the Cloudflare dashboard or its management API, not from this tool. All four checks must pass, and the exit code must be 0. Before deployment, any 64-digit hexadecimal value shows the results above.

**The target guard is local.** The tool compares the ID that the Worker returns with the expected one. If they differ, it prints `TARGET_MISMATCH`, makes no further call and exits with code 3. To show this, run the proof again with one digit of the expected ID changed. This does **not** show the Worker refusing anything: `target` takes no input. Refusal by the Durable Object needs signed requests, which carry a `target` field, and must be tested when they are implemented.

## 4. Deploy the entrypoint to the test Worker (requires approval)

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

**The minimum is not established.** The proof ran with a full `wrangler login`, which includes `workers_scripts:write` and many unrelated write permissions. That shows what is sufficient, not what is necessary.

Wrangler's source shows that the tunnel uploads a preview script (`POST /accounts/<id>/workers/scripts/<name>/edge-preview`). The likely minimum is therefore an API token with only *Workers Scripts: Edit* on this account. To confirm it, run the proof with that token in `CLOUDFLARE_API_TOKEN`, then with a *Workers Scripts: Read* token, which should fail.

**Security implication.** A credential that can write Workers scripts can also deploy code to the demonstration Worker. ADR-006 accepts this: signatures will identify the operator, but cannot stop an account administrator.
