# Deployed journal persistence: results

**Run on 2026-12-23** for issue [#54](https://github.com/ashishpadave/google-sheets-mcp/issues/54), against a separate test Worker on Cloudflare, with synthetic data only.

## 1. Result

On Cloudflare, a write interrupted by a deployment was still in the journal afterwards. It was reconciled before the next write, was not sent again, and blocked all later writes. The block survived a normal redeployment and an idle period. Reads kept working throughout.

**What was tested.** The test used `google-sheets-crm-mcp-journal-test`: the same unmodified source and Durable Object configuration as the demonstration Worker, but its own namespace, bearer token and worksheet. **Persistence in the demonstration Worker's own namespace is inferred from this, not directly verified.**

The owner approved this second Worker as an exception for this test only ([decision](https://github.com/ashishpadave/google-sheets-mcp/pull/60#issuecomment-7992372567)). It is not a pattern for the application. Section 6 explains why it was needed.

## 2. How the evidence works

The journal cannot be read from outside, and no tool was added to read it. Its state is shown by behaviour, through the normal MCP tools:

- `INTERNAL_ERROR` without an `operation_id` is what the client gets when the object is reset during a write.
- `WRITE_UNRESOLVED` without an `operation_id` means an **earlier** journal entry stopped the write before it was journaled itself.
- An interrupted add whose row is then deleted can cause that refusal only if its `PENDING` entry survived the reset. A lost entry, or one already `SUCCEEDED` or `FAILED`, would let the next write through.

`wrangler tail` showed which version the Worker and the object were running.

## 3. Results

Times are UTC. "Three writes" means a new add, a retry of the interrupted add, and an enhancement of another contact.

| # | Scenario | Trigger | Observed |
|---|---|---|---|
| 1 | Write interrupted in flight | Adds sent one after another during `wrangler deploy --durable-objects-code-update-mode immediate` | 12:26:21: an add returned `INTERNAL_ERROR`, and its row was in the worksheet |
| 2 | `PENDING` entry reconciled before the next write | The row was deleted, then a different add was sent | 12:26:31: `WRITE_UNRESOLVED`, no `operation_id`. Neither row was in the worksheet: nothing was resent or written |
| 3 | All writes blocked | Three writes | 12:27:00: `WRITE_UNRESOLVED` for each. Worksheet unchanged |
| 4 | Normal redeployment | `wrangler deploy`, default settings, without `--var` | 12:27:22: same three refusals, worksheet unchanged. Tail showed the Worker **and the object** move from version `5bb0a8cc` to `c06ba460` |
| 5 | Idle period | 330 s without a request | 12:33:02: same three refusals, worksheet unchanged |
| 6 | No automatic clearing | The deleted row was put back | 12:33:08: still the same three refusals |
| 7 | Reads while blocked | `search_contacts` after each set of three writes | Returned the expected contact every time |

**Interruption attempts.** Three immediate deployments were made while adds were running. The first interrupted nothing. The second stopped an add that left no row, and the next write succeeded, so no possibly-sent write was pending. The third gave scenarios 1 and 2.

**During the rollout.** One request returned HTTP 500 a few seconds after the secrets were first set. The next eight succeeded. The likely cause is an isolate that did not have the new secret yet, but the response body was not recorded.

## 4. Observed, inferred and not shown

| | |
|---|---|
| **Observed** | An add failing during an immediate deployment. The write block before and after a new version. The object running the new version. Reads while blocked |
| **Inferred** | **Different isolates:** versions `5bb0a8cc` and `c06ba460` both saw the block, and two versions cannot share an isolate. Isolates within one version cannot be told apart from outside. **Object reset:** the failed add matches Cloudflare's [documented behaviour](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/), but the reset message itself was not captured. **Eviction:** Cloudflare documents it after 70–140 s idle; nothing reported that it happened, and no supported way to force it was found |
| **Not shown when deployed** | An interrupted add reconciled to `SUCCEEDED`: from outside, it looks the same as an add that finished just before the reset. An interrupted enhancement. Both are covered by the local reliability tests only |

The interruption was timed by chance within a stream of adds. It was one successful run, not a measure of reliability.

## 5. Isolation and cleanup

- **The demonstration was not changed.** Its deployment list and the contents of its `Deployed` worksheet (25 contacts) had the same hashes before and after, and `/health` returned 200 afterwards.
- **Test Worker:** its `workers.dev` address is off (`/health` returns 404) and both secrets are deleted. Cloudflare versions capture their bindings, so do not roll this Worker back: an older version may bring the secrets back.
- **Kept on purpose:** the test Worker, its blocked coordinator and the worksheet `JournalTest 2026-12-23`. Do not delete the Worker: that would destroy the journal. Its writes stay blocked, because no tool to resolve an entry exists.
- **Test rows removed:** only the interrupted add's row, which was later restored.

## 6. Why a second Worker was needed

`WriteCoordinator` reads its worksheet from its own Worker's `env`, not from its object name ([`write-coordinator-object.ts`](../../src/coordinator/write-coordinator-object.ts)). A harness bound to the deployed class through `script_name` would therefore get a separate journal but write to the demonstration worksheet.

This was reproduced in local `workerd`, with the unmodified bundle and a mocked Google API. A harness addressed the object named for worksheet `Isolated`, in a Worker configured with `Normal`. The add returned `CREATED`, and every data request went to `Normal`, including the append.

## 7. Reproduce

Needs approval, because it deploys a Worker. Use Bash and a worksheet of its own that holds only the contract header.

1. Deploy under a separate name, then set both secrets with `npx wrangler secret put <NAME> --name "$W"`. Use a new bearer token.

   ```sh
   W=google-sheets-crm-mcp-journal-test-2   # never the demonstration Worker's name
   npx wrangler deploy --name "$W" \
     --var "GOOGLE_SPREADSHEET_ID:$SPREADSHEET_ID" --var "GOOGLE_SHEET_NAME:$SHEET_NAME"
   ```

2. Add one contact, and check that its row is in the test worksheet only. To get its `record_version` for the enhancement, send another add with the same email.
3. Send adds one at a time, each with a new `idempotency_key` and email. Meanwhile run the command below. **Stop at the first error**: any further write would reconcile the entry.

   ```sh
   npx wrangler deploy --name "$W" --durable-objects-code-update-mode immediate
   ```

4. If the failed add's row is in the worksheet, delete it. Then send one different add. `WRITE_UNRESOLVED` completes scenarios 1 and 2. If it succeeds, repeat step 3.
5. Send the three writes and a search. Repeat them after `npx wrangler deploy --name "$W"`, after more than 5 minutes without requests, and after restoring the row.
6. Clean up without deleting the Worker: turn off its `workers.dev` address in the dashboard, then run `npx wrangler secret delete <NAME> --name "$W"` for both secrets.

Keep to about one add per second: Google limits Sheets reads per minute.
