# Deployed journal persistence: feasibility and test design

**Status: blocked on an owner decision (2026-12-23).** No deployed check has been run for issue [#54](https://github.com/ashishpadave/google-sheets-mcp/issues/54). Nothing was deployed, and no Cloudflare or Google resource was changed.

This records the time-boxed feasibility investigation the issue asks for: what blocks the test, the evidence, and a test design that can run once the owner chooses an approach.

## 1. Result

A separate harness Worker can probably reach the deployed `WriteCoordinator` namespace, but it cannot run an isolated test there.

- **The object's name does not choose its worksheet.** `WriteCoordinator` reads the spreadsheet ID and worksheet name from its own Worker's `env` ([`write-coordinator-object.ts`](../../src/coordinator/write-coordinator-object.ts)). The name only selects which journal is used.
- **A harness would therefore write to the demo worksheet.** Addressing the coordinator named for a test worksheet gives a separate journal, but its reads and writes still go to `Deployed`. Two coordinators would then write to one worksheet without serialization, which ADR-004 rules out.
- **Avoiding that needs something the issue does not permit:** changing the public Worker's configuration, changing application code, or using a different Durable Object namespace. Guardrails 2 and 5 say to stop here.

## 2. Evidence

### Observed locally

Two Workers ran in local `workerd`, with synthetic credentials and a mocked Google API. The application was the unmodified bundle from `wrangler deploy --dry-run --outdir`, configured with worksheet `Normal`. The harness bound its class through `script_name` and called `addContact` on the object named `[<id>, "Isolated"]`. The mock offered both worksheets. The add returned `CREATED`, with these Google requests:

```text
GET  /v4/spreadsheets/<id>?fields=sheets.properties(title,sheetType)
GET  /v4/spreadsheets/<id>/values:batchGet?ranges='Normal'!1:1&ranges='Normal'!A2:H&...
GET  /v4/spreadsheets/<id>/values:batchGet?ranges='Normal'!1:1&...
POST /v4/spreadsheets/<id>/values/'Normal'!A:H:append?...
```

Every data request went to `Normal`; none went to `Isolated`. This was not repeated on Cloudflare, because doing so would write to the demo worksheet.

### Documented by Cloudflare (read on 2026-12-23, not observed)

| Topic | Documentation | Consequence |
|---|---|---|
| Binding to another Worker's class | [`script_name`](https://developers.cloudflare.com/workers/wrangler/configuration/#durable-objects) is supported. Whose `env` the object uses is not stated | Tested locally, above |
| Code update on deployment | [Default](https://developers.cloudflare.com/durable-objects/deployments/durable-objects-code-updates/): `deferred`, up to 300 s. An active object may keep its old code until it hibernates or the delay ends. `immediate` resets it at once | A normal redeployment usually does not interrupt a write. `--durable-objects-code-update-mode immediate` is a supported way to do so, and the pinned Wrangler offers it |
| Requests in flight at a reset | [Requests that access storage](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/) are stopped with an error | A write reset between dispatch and its outcome leaves a `PENDING` entry |
| Storage at a reset | [Persisted state is not affected](https://developers.cloudflare.com/durable-objects/observability/troubleshooting/) | The claim this issue must confirm |
| Idle eviction | Hibernation after 10 s if eligible, otherwise eviction after 70–140 s idle | Can be waited for. No supported way to force it from outside was found, so it can only be **inferred** |

### Existing local tests (supporting evidence only)

These run in local `workerd` and prove nothing about Cloudflare's deployed platform. On this branch, 120 of 120 tests passed in the five files run. They cover:

- a `PENDING` entry reconciled before the next write, and never resent, after an object is aborted mid-write;
- an `UNRESOLVED` entry still blocking after `evictDurableObject`;
- `search_contacts` working while writes are blocked.

```sh
npx vitest run --project worker test/coordinator test/reliability \
  test/application/write-coordinator.test.ts test/deployment-config.test.ts
```

## 3. Options

| | A. Second Worker, same source (recommended) | B. Temporarily repoint the public Worker | C. Local evidence only |
|---|---|---|---|
| How | Deploy the unmodified source under another name, with its own namespace, token and test worksheet | Deploy the public Worker with `GOOGLE_SHEET_NAME` set to a test worksheet, test, then restore it | No deployed test |
| Tests the existing namespace | No. Same class, configuration and platform, but a separate namespace | Yes | No |
| Risk to the demo | None to its journal or worksheet: nothing is shared but the spreadsheet and service account | The demo serves the test worksheet meanwhile. A wrong restored value would select an empty journal. During the switch, an object and its caller may briefly have different configurations | None |
| Exception needed | Guardrails 2 and 5: a new Durable Object identity. Also the deployment guide's rule against `--name` | Guardrail 2: changes the public Worker's configuration. ADR-004 also requires showing first that its journal is clear | The deployed criteria stay unmet |

Neither A nor B adds a route, tool, RPC method or application change.

**Why A.** What needs confirming is Cloudflare's behaviour for this class and configuration, and A exercises both. Its limit must be stated with the results: persistence in the public Worker's own namespace would be inferred from an identical Worker, not observed.

## 4. Test design (for option A; not run)

The test uses only the MCP endpoint and direct edits to the test worksheet. The journal cannot be read from outside, so its state is shown by behaviour. The key property is that an add interrupted after dispatch, whose row is then removed, can only become `UNRESOLVED` if its `PENDING` entry survived.

**Setup.** Create a dedicated worksheet with the contract header. Deploy the source under the test name with the two variables, a new bearer token and the service-account secret. Add one contact and confirm that it appears only in the test worksheet.

| # | Scenario | Trigger | Evidence that proves it |
|---|---|---|---|
| 1 | Interrupted `PENDING` write | Send adds one after another while deploying with `--durable-objects-code-update-mode immediate`. Repeat until one add returns an error and its row is in the worksheet | The error and the row, with timestamps. These alone do not prove `PENDING`; scenario 2 does |
| 2 | Reconciled before the next write, never resent | Before any other write, delete that row. Then add a different contact | `WRITE_UNRESOLVED`, and neither row appears. If the add succeeds instead, the entry was not `PENDING`: repeat scenario 1 |
| 3 | `UNRESOLVED` blocks all writes | Add another contact, retry the interrupted one, and enhance an existing one | `WRITE_UNRESOLVED` each time, and no row changes |
| 4 | Reads while blocked | `search_contacts` after each blocked write | Normal results |
| 5 | Normal redeployment | `wrangler deploy` with default settings. Wait longer than 300 s, then repeat 3 and 4 | A new version ID, with writes still blocked |
| 6 | Different Worker isolates | Compare the responses from before and after scenario 5 | Different versions cannot share an isolate. Isolates within one version cannot be told apart from outside |
| 7 | Idle eviction | Send nothing for at least 5 minutes, then repeat 3 and 4 | Writes still blocked. The eviction itself is inferred from Cloudflare's documented timing |
| 8 | No automatic clearing | Restore the row deleted in scenario 2, then repeat 3 | Writes still blocked |

**Not provable this way.** An interrupted add that reconciles to `SUCCEEDED` looks the same from outside as one that completed just before the reset. That branch would rest on the local tests.

**Cleanup.** Disable the test Worker's `workers.dev` address and remove its secrets. Keep the Worker, its blocked coordinator and the test worksheet: deleting the Worker would destroy the journal.

## 5. Acceptance criteria

| Criterion (shortened) | State |
|---|---|
| Test design identifies triggers and evidence | Drafted in section 4, pending the choice of approach |
| State verified across isolates | **Unmet** |
| State verified across a redeployment | **Unmet** |
| Interrupted `PENDING` entry reconciled first | **Unmet** when deployed; passes locally |
| `UNRESOLVED` persists and blocks | **Unmet** when deployed; passes locally |
| Reads available while blocked | **Unmet** when deployed; passes locally |
| Isolated worksheet and coordinator | **Unmet**: no test has run. This is the criterion that blocks the harness |
| No public fault-injection or administrative route | Met so far: no code changed |
| Observed and inferred events distinguished | Done for this investigation; pending for results |
| Cleanup documented | Planned in section 4. Nothing to clean up yet |
| Results, limitations and steps documented | Partly: the investigation only |
