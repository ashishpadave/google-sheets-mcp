> **Historical investigation result. Not the current application implementation.**
>
> Copied unchanged below this notice on 2026-12-22 as evidence for [ADR-004](../decisions/ADR-004-durable-object-write-coordinator.md) and [ADR-005](../decisions/ADR-005-typescript-cloudflare-workers.md). Original location: `spikes/cloudflare-python-workers/findings/cloudflare-workers-architecture-comparison.md`. Source: never committed; preserved in stash `419c528` ("preserve: issue-14 findings docs") and in the backup taken on 2026-12-22.
>
> It records what the issue #13 and #14 spikes found or planned at the time. Statements such as "recommendation, not an approved decision" or "awaits confirmation" describe the status then; the approved decisions are the ADRs. Links to spike source files, and to documents not copied here, do not resolve in this branch. See the [evidence index](README.md).

---

# Cloudflare Workers architecture comparison: Python or TypeScript, with a Durable Object

Issue #13 spike, Phase E follow-up. Evaluated 2026-12-21 at commit `5690f36`. **This is a recommendation, not an approved
decision.** It changes no code, ADR or requirement.

| Label | Meaning |
|---|---|
| **[D]** | Demonstrated by running it in **local** workerd. Never deployed |
| **[O]** | Official documentation, read on 2026-12-21. Codes such as O3 refer to [Sources](#sources) |
| **[I]** | Engineering inference |
| **[U]** | Untested assumption |

## 1. Executive summary

**Recommendation: TypeScript on Cloudflare Workers, with one Durable Object as the only writer.**

- **Concurrency does not separate the languages.** With the same coordinator design, both gave the same outcomes in
  scenarios A to E [D].
- **Everything around the coordinator does.** TypeScript scores **4.15** out of 5 and Python **3.10**. TypeScript uses the current MCP SDK
  with no adapter, and Google's own client runs in workerd [D]. Python needs a custom adapter, an older SDK line and hand-written
  sign-in.
- **A Durable Object alone is not enough.** Without a queue it wrote up to 10 rows for one contact [D]. A queue alone is not enough
  either: a restart during a write still produced a duplicate [D].
- **The complete design has four parts:** one named object, a queue, a durable journal, and a rule to settle unfinished writes before starting
  new ones. Both options need all four.
- **Cost does not decide it.** Both fit the $5 Workers Paid plan at the expected load.
- **This replaces the Phase E recommendation of Docker**, which conflicts with the hosting constraints.

**Biggest open risks:** nothing has run on Cloudflare's real network, and no option has read or written a shared Google Sheet.

### Constraints and conflicts in the documents

The constraints are: Cloudflare hosting, and no Docker or laptop deployment, home workstation, Cloudflare Tunnel or Caddy.

| # | Conflict | Where |
|---|---|---|
| 1 | [Phase E](phase-e-architecture-evaluation.md) recommends Docker and suggests Cloudflare Containers. Containers run a Docker image, so this document treats them as excluded too | Phase E, section 8 |
| 2 | The approved topology is a Docker container behind Cloudflare Tunnel and a reverse proxy | [Architecture](../../../docs/architecture/architecture.md) section 11, [ADR-001](../../../docs/architecture/decisions/ADR-001-streamable-http.md) |
| 3 | A Docker build is mandatory | NFR-08 and AC-08 |
| 4 | One application instance with an in-process lock is mandatory. Workers may run many instances | FR-08, AC-05, [ADR-003](../../../docs/architecture/decisions/ADR-003-google-sheets-consistency.md) |
| 5 | "No persistent cache, queue, database or distributed lock". The coordinator is a queue with a small journal | [Operational limits](../../../docs/requirements/operational-limits.md) section 6 |
| 6 | TypeScript is mandatory (FR-01, NFR-06), but the README and handoff call Python the approved direction. Issue #13 says it does not approve that change | [README](../../../README.md), [handoff](../../../docs/handoff/NEW-CHAT-HANDOFF.md) |
| 7 | The spike decided "No Durable Objects". That covers the spike, not the product | [CLAUDE.md](../CLAUDE.md) |

Conflicts 2 to 5 apply to both options. Python also needs FR-01 and NFR-06 changed. These are reported here, not resolved.

### Method

1. Read the spike evidence, requirements and current official documentation.
2. List the facts that were missing and would decide the comparison. There were five:
   whether a queue works inside a *Python* object, whether a FastMCP tool can call one, whether Google's Node client runs in workerd,
   what a restart during a write does, and how retries behave with a journal.
3. Settle them with one throwaway probe outside the repository, running the same design in both languages. See the [appendix](#appendix-the-probe).
4. Score with one set of weights, then test whether other weights change the answer.

## 2. Architecture diagrams

### Option 1: Python Workers and a Durable Object

```mermaid
flowchart LR
    C[MCP client] -->|HTTPS| W
    subgraph W["Python Worker, many isolates"]
      A1[Auth, host check, 32 KiB limit] --> L[Custom lifecycle adapter] --> M[FastMCP 1.x, stateless] --> S1[Search]
    end
    M -->|add, enhance| D
    subgraph D["Python Durable Object, one named instance"]
      Q[Queue: asyncio.Lock] --> E[Journal, check, write]
      E --- J[(SQLite journal)]
    end
    S1 --> G[Hand-written Google client, Web Crypto]
    E --> G2[Same hand-written client]
    G --> GS[(Google Sheet)]
    G2 --> GS
```

### Option 2: TypeScript Workers and a Durable Object

```mermaid
flowchart LR
    C[MCP client] -->|HTTPS| W
    subgraph W["TypeScript Worker, many isolates"]
      A1[Auth, host check, 32 KiB limit] --> M[MCP SDK 2.x, stateless] --> S1[Search]
    end
    M -->|add, enhance| D
    subgraph D["TypeScript Durable Object, one named instance"]
      Q[Queue: promise chain] --> E[Journal, check, write]
      E --- J[(SQLite journal)]
    end
    S1 --> G[Official Google client]
    E --> G2[Official Google client]
    G --> GS[(Google Sheet)]
    G2 --> GS
```

## 3. Component responsibilities

| Component | Responsibility | Python | TypeScript |
|---|---|---|---|
| Worker entry point | Bearer token, hostname, body limit | Limits and host check built [D]; token not built | None built for the CRM |
| MCP layer | Protocol, three tools, schemas | SDK 1.30.0 plus a 322-line adapter [D] | SDK 2.6.0, own Workers-compatible handler [D] |
| Search | Read the sheet and filter. No coordination needed | In the Worker | In the Worker |
| Coordinator | One Durable Object named after the spreadsheet and worksheet. Owns every write | Works [D] | Works [D] |
| Journal | Remembers each operation across restarts. Stores no contact data | SQLite in the object | Same |
| Google client | Sign-in, renewal, API calls | Hand-written. Google accepted its token [D] | Official library. Tested against a mock only [D] |
| Google Sheet | The contact data. Remains the source of truth | Same | Same |

### TypeScript compatibility, as checked

| Question | Finding |
|---|---|
| MCP SDK 2.x on Workers | `@modelcontextprotocol/server` 2.6.0 ran unchanged and called the object from a tool [D] |
| Stateless Streamable HTTP | Supported, and Cloudflare documents it as needing no Durable Object or session [O9] |
| Cloudflare's own `agents` wrapper | Optional. Version 0.37.1 requires SDK 2.4.0 exactly, so using the SDK directly avoids that pin [O10] |
| `google-auth-library` 11.4.1 and `@googleapis/sheets` 18.3.0 | Sign-in, a read and an append all worked in workerd [D]. Only the URLs were redirected to the mock. Signing and transport were the library's own |
| Node.js APIs | On by default for compatibility dates from 2026-08-04. Some modules are stubs that throw when called [O8], so each new library must be tested |
| Bundle size | 706 KiB for MCP and coordinator, plus about 300 KiB for Google. Python: 11.8 MiB. Both are under the 64 MiB limit [D, O7] |

If the Google library causes trouble, a small Web Crypto client is the fallback. The Python spike proved that method with Google itself.

## 4. Request and write flows

```mermaid
sequenceDiagram
    participant C as MCP client
    participant W as Worker (any isolate)
    participant D as Durable Object (one)
    participant G as Google Sheets
    C->>W: add_contact(idempotency_key, ...)
    W->>W: Authenticate, validate
    W->>D: add(...)
    Note over D: Wait in the queue
    D->>D: Settle any unfinished write
    D->>D: Key already done? Return the stored result
    D->>G: Read contacts
    alt Email exists
        D-->>C: Duplicate candidates, nothing written
    else
        D->>D: Journal: pending
        D->>G: Append row
        D->>D: Journal: done
        D-->>C: Contact created
    end
```

- **Search** goes from the Worker straight to Google. It never enters the queue.
- **Enhance** follows the same path. Inside the queue it re-reads the row, compares the fingerprint, then writes.
- **Contact IDs** stay as approved: derived from the idempotency key. That is how an unfinished append is recognised later.

## 5. Concurrency strategy

### Why each part is needed

| Part | Without it |
|---|---|
| **One named object** | Each Worker isolate has its own memory, so a lock there protects nothing across isolates |
| **Queue** | Other requests run while the object waits for `fetch()` [O1]. Result: up to 10 rows for one contact [D] |
| **Journal** | A restart forgets which operations finished |
| **Settling** | An append can land after the object that sent it has died. Result: 2 rows for one contact [D] |

**Queue choice.** A promise chain in TypeScript or an `asyncio.Lock` in Python. `blockConcurrencyWhile()` also gave one row in both languages [D], but it
stops every other request, and the object resets after 30 seconds or on any exception [O2]. A slow Google call could reach that, so it is not recommended.

**A correction to earlier findings.** The spike showed that a lock shared between requests fails in a Python *Worker*. It works inside a Python *Durable
Object* [D]. That removes Python's largest objection in Phase E.

### Why the journal also guards against two writers

Cloudflare can briefly run an old and a new instance of the same object. It checks uniqueness only when a request starts and when it touches storage [O3].
An old instance that touches storage is stopped. Outgoing requests are also held until earlier storage writes are saved [O1].

So writing "pending" just before each Google write means an outdated instance cannot *start* a new one [I]. What remains is a write already sent, which settling
handles.

### Settling

Before any new write, for each pending entry: wait until the Google timeout plus a margin has passed, read the sheet, and look for the contact ID. If it is there,
mark the entry done. If not, clear it and continue. This must cover **all** pending entries, not only the same key: a different key with the same email also
produced a duplicate [D].

**This is not absolute.** Google may process a request for up to 180 seconds [O12], far beyond our 10-second timeout. A write landing after the wait could still
duplicate [I].

### Scenario results

The same tests ran against both options in local workerd, with a fake sheet that takes 50 ms per step.

| Scenario | Expected | Python [D] | TypeScript [D] |
|---|---|---|---|
| **A** Ten adds, same email, 5 rounds | 1 row | 1 row each round; 9 told "duplicate" | Same |
| A without the queue | Not safe | 10 rows every round | 3 to 10 rows, usually 10 |
| A through an MCP tool call | 1 row | 1 row | 1 row |
| **B** Ten different adds, 5 rounds | 10 rows | 10 unique rows each round, 2.2 s | 10 unique rows each round, 2.1 s |
| **C** Client gives up, then retries | 1 row, same result | 1 row, original result returned | Same |
| C again, after the contact was enhanced | Original result | Original result | Same |
| C with the same key, different data | Conflict | Conflict | Same |
| **D** Two enhancements, same version | One wins | One updated, one stale | Same |
| **E** Restart during a write, no settling | Not safe | **2 rows** | **2 rows** |
| E with settling, same key or a new one | 1 row | 1 row | 1 row |
| E Restart with ten queued | No silent loss | All 10 callers got an error; retries gave 10 unique rows | Same |
| E Whole process killed, then retry | Original result | Original result returned | Same |

Row 2 of scenario C fixes a gap in the approved design, where such a retry would wrongly report a conflict.

### Scenario E: guaranteed or assumed

| Question | Answer | Basis |
|---|---|---|
| Are queued writes preserved? | **No.** The queue is in memory. Waiting callers get an error, not a false success | [D] |
| Does an accepted operation disappear silently? | No. "Created" is returned only after Google confirms and the journal is saved | [D] order; [O1] saved before the reply |
| Does idempotency survive a restart? | Yes, because the journal is on disk | [D], [O4] |
| Can clients safely retry? | Yes, with the **same** key. A new key is caught by the email check, but not for phone-only contacts | [D]; phone-only [I] |
| Will Cloudflare warn before a restart? | No. There are no shutdown hooks | [O3] |
| Is a duplicate impossible? | No. See the 180-second case above, and people editing the sheet by hand | [I] |

**Should the queue itself be durable?** No. It would mean answering "accepted" before the write is done, which the approved tool contract does not allow. An error
plus a safe retry is simpler.

## 6. Failure and retry handling

| Failure | Handling |
|---|---|
| Google refuses the write (4xx) | Nothing was written. Clear the entry and return a safe error |
| Google times out, or returns 5xx on a write | Outcome unknown. Leave the entry pending, settle it, and never repeat the append blindly |
| Google 429 on a read | Up to two retries, as approved |
| Queue too long | Refuse early with "busy, retry". Nothing has been sent, so this is safe |
| The object restarts | The Worker gets an error. Return "outcome unknown, retry with the same key" |
| Client disconnects | Under MCP 2026-07-28 this means cancel [O11]. Stop freely before the write is sent, never after it |
| An enhancement times out | Journal it by contact, version and changes, so a retry gets the first result. **Designed, not probed** |
| Journal lost or pruned | The contact ID in the sheet still identifies earlier adds |

- **Cloudflare retries some calls by itself**, up to five attempts. A method never runs twice because of this unless it is marked `retryable()` [O5]. Do not mark
  the write methods at first: MCP client retries are enough.
- **Report these as tool results, not HTTP errors.** The spike found that an HTTP error closes the Python SDK client's whole connection [D].

## 7. Weighted comparison

### Weights

| Criterion | Weight | Why |
|---|---:|---|
| Concurrency and data integrity | 25 | The hardest mandatory requirement |
| Maintainability | 15 | One person maintains this; NFR-06 is mandatory |
| MCP compatibility | 10 | Mandatory, but both options can meet it |
| Google integration | 10 | Mandatory, same reasoning |
| Security | 10 | Mandatory, same reasoning |
| Runtime compatibility | 10 | Decides how often the platform surprises us |
| Operational complexity | 10 | A small project with no operations team |
| Cost | 5 | Small amounts for every option |
| Portfolio value | 5 | A real goal, but not a reason to accept weaker engineering |

Scores: 5 = met by standard means, 4 = small gap, 3 = custom or unverified work, 2 = significant problem, 1 = not met.

**The weights were written after the probe ran**, so they were not blind to its results. The sensitivity table below is the check on that. The scores are one evaluator's judgement.

### Scores

| Criterion | Weight | Python + DO | TypeScript + DO | Docker (reference only) |
|---|---:|---:|---:|---:|
| Concurrency and data integrity | 25 | 4 | 4 | 4 |
| Maintainability | 15 | 2 | 4 | 5 |
| MCP compatibility | 10 | 3 | 5 | 5 |
| Google integration | 10 | 3 | 4 | 5 |
| Security | 10 | 3 | 4 | 3 |
| Runtime compatibility | 10 | 2 | 4 | 5 |
| Operational complexity | 10 | 3 | 4 | 2 |
| Cost | 5 | 4 | 5 | 3 |
| Portfolio value | 5 | 4 | 4 | 3 |
| **Weighted score** | **100** | **3.10** | **4.15** | **4.05** |

**Docker is not eligible.** It breaks the hosting constraints, and it has never been run in this project. It is listed only to show what the constraints cost, which on
this scoring is nothing significant.

### Reasons

| Criterion | Reasoning |
|---|---|
| Concurrency | Python and TypeScript behaved the same [D]. Neither gets 5: the 180-second case and deployed behaviour are open. Docker's lock is simple but has no journal, and a deployment overlap could create two writers |
| Maintainability | Python means owning the adapter, a Google client, two lockfiles and tests that can pass on normal Python yet fail on Workers. Its error-prone language boundary also broke the first version of the probe |
| MCP | TypeScript uses the current SDK. Python was proven on 1.x, which receives only critical fixes. Python 2.x on Workers is untested |
| Google | TypeScript can use the official client, though only a mock was tested. Python's sign-in is hand-written, but Google has accepted it |
| Security | Both use Worker secrets. Python must keep a vulnerable `cryptography` build out by hand. Cloudflare's OAuth library, the path to user identity, is TypeScript [O13] |
| Runtime | Python runs as WebAssembly inside the same 128 MB, and uses more CPU. TypeScript is native to the platform |
| Operations | One TypeScript toolchain, against two for Python. Docker needs a host, a tunnel and a proxy |
| Cost | See section 8 |
| Portfolio | Both show edge deployment, MCP and careful concurrency. Python Workers is rarer; TypeScript is closer to what employers run [I] |

### Sensitivity

| Change | Python | TypeScript | Docker |
|---|---:|---:|---:|
| As weighted | 3.10 | **4.15** | 4.05 |
| All criteria equal | 3.11 | **4.22** | 3.89 |
| Any one criterion doubled | 2.96–3.28 | **4.12–4.23** | 3.86–4.17 |
| Portfolio value raised from 5 to 30 | 3.28 | **4.12** | 3.84 |
| Python SDK 2.x works and removes the adapter | 3.35 | **4.15** | 4.05 |
| Python gains a point everywhere except concurrency | 3.85 | **4.15** | 4.05 |
| Google's client fails when deployed | 3.10 | **4.05** | **4.05** |

**TypeScript beats Python in every row.** Against Docker the gap is too small to mean much: Docker edges ahead if maintainability is doubled. The constraints decide that one, not the scores.

## 8. Cost assessment

Prices are from Cloudflare's pages on 2026-12-21 [O6].

| | Free plan | Paid plan, $5 a month minimum |
|---|---|---|
| Worker requests | 100,000 a day | 10 million a month, then $0.30 per million |
| CPU | **10 ms per request** | 30 million ms a month, then $0.02 per million ms |
| Durable Object requests | 100,000 a day | 1 million a month, then $0.15 per million |
| Durable Object time | 13,000 GB-s a day | 400,000 GB-s a month, then $12.50 per million |
| Rows written | 100,000 a day | 50 million a month, then $1 per million |
| Storage | 5 GB | 5 GB-month, then $0.20 per GB-month |

### Illustrative workload

Assumptions [U]: 20% of tool calls are writes, each write keeps the object busy for 2 seconds and writes 6 rows, each tool call costs 3 HTTP requests,
and a request uses 10 ms of CPU in TypeScript or 50 ms in Python. **The CPU figures are guesses**; only a deployment can measure them.

- **Typical:** 1,000 tool calls a day.
- **Ceiling:** 60 tool calls a minute without a break. That is our approved rate limit, and also Google's read quota.

| Per month | Typical | Ceiling |
|---|---:|---:|
| Tool calls | 30,000 | 2,592,000 |
| Worker requests | 90,000 | 7.8 million |
| Durable Object requests | 6,000 | 518,000 |
| Durable Object time | 1,500 GB-s | 129,600 GB-s |
| Rows written | 36,000 | 3.1 million |
| **TypeScript total** | **$5.00** | **$5.96** |
| **Python total** | **$5.00** | **$12.18** |

- Only CPU ever leaves the included amounts. The $5 plan covers the whole account, and the handoff says the owner already has it, so the likely extra cost is **zero**.
- **Google's quota limits the bill** for accepted calls. Rejected calls still cost a request, so set a Cloudflare spending limit before going public.
- **Free plan:** the request counts fit, and Durable Objects are available with SQLite storage. The 10 ms CPU limit is the obstacle. TypeScript might pass on a small
  sheet, Python probably would not [I]. **Plan on Workers Paid for both.**

**Phase E's Containers estimate is confirmed as far as it went.** Always on, the smallest size costs $1.42 for memory and $0.32 for disk, or $1.74 a month above the plan. CPU,
which that figure left out, could add up to $2.84. It is excluded here anyway.

## 9. Production risks

### Platform behaviour

| Topic | What is known | Consequence |
|---|---|---|
| Object availability | One instance in one place. Restarts happen for updates, inactivity or moves, without warning [O3] | Writes pause briefly. Searches continue |
| Idle objects | Removed from memory after about 10 seconds [O3] | Memory is only a cache. Idle time is not billed |
| Code updates | By default an active object may keep old code for up to 5 minutes [O14] | Worker and object versions must understand each other |
| CPU | 30 s per request on Paid, up to 5 minutes [O7] | Not a concern on Paid |
| Memory | 128 MB per isolate [O7] | Up to 5,000 contacts of 2,000-character notes is 10.9 MB as text. Read only ID and email columns for the duplicate check |
| Google quota | 60 reads and 60 writes a minute. A service account counts as one user [O12] | Each write needs a read, and searches share it. The approved limit of 60 calls a minute leaves no margin |
| Tokens | Valid for about an hour | Cache in memory in each isolate and object, and renew early. The Node library should do this [I]; Python must build it |
| Identity | One shared token identifies nobody ([ADR-002](../../../docs/architecture/decisions/ADR-002-authentication.md)) | Fine for the demonstration. User identity needs OAuth and a new ADR |
| Rate limiting | Cloudflare's built-in limiter is approximate and per location [O15] | An exact limit would need the object, at the cost of a call on every request |

### Open risks

| Risk | Affects | How to settle it |
|---|---|---|
| **Shared-sheet reads and writes never tested** | Both | Integration test on a synthetic sheet |
| **Nothing deployed** | Both | A small private deployment |
| Google's client was tested only against a mock | TypeScript | One real sign-in, or use the Web Crypto fallback |
| A write lands after the settling wait | Both | Longer wait for unresolved entries. Google also lets a request create metadata with a chosen unique ID [O16]; sent together with the append, that might reject a duplicate outright. **Untested idea**, worth a short probe |
| CPU and memory with 5,000 contacts | Both, Python more | Deployed load test |
| Phone-only contacts retried with a new key | Both | Already accepted as a known limitation. Clients must reuse the key |
| Journal and sheet disagree after a manual deletion | Both | Decide whether a retry returns the old result or adds again |

### What can be shown where

| Locally | Only on Cloudflare |
|---|---|
| Queue, journal and settling logic | How requests spread over many isolates |
| Restart through an abort or a killed process | Real eviction, moves and runtime updates |
| Retry and conflict results | Two instances overlapping, and storage refusing the old one |
| Protocol behaviour with real clients | Client disconnects through Cloudflare's network |
| Google errors, with a fake API | CPU time, memory limits, cold starts and the bill |

## 10. Final recommendation

**Adopt TypeScript Workers with one Durable Object as the only writer**, subject to the checks below.

1. **It meets the constraints** without giving up the approved language, SDK or Zod.
2. **Its write safety equals Python's**, so nothing is lost where it matters most.
3. **There is less to own:** no lifecycle adapter, no hand-written Google client, one lockfile.
4. **It is on the supported path.** Cloudflare documents this MCP SDK on Workers, and it is the current version.

**Python with a Durable Object is viable, not broken.** Choose it if showing Python on Workers is itself a goal. The price is the adapter, the older SDK and more
maintenance. The spike's findings carry over: hostname checks, the body limit, the Web Crypto sign-in and the retry rules all apply to TypeScript.

### What would change this

| If | Then |
|---|---|
| Python becomes a stated goal | Python Workers + DO, after testing SDK 2.x |
| Deployed tests show duplicates despite settling | Try the metadata idea, or move contacts into the object's own database and revisit ADR-003 |
| Docker hosting becomes acceptable | Reopen the choice. The scores are close |

### Suggested order, each step needing approval

1. Owner accepts or rejects this recommendation.
2. Update the documents in the conflict table, and record the decision in a new ADR.
3. **Before building the CRM**, run one small private deployment: a real shared-sheet read and append through the object, scenarios A to E, and the CPU and memory figures.
4. Begin the existing issues, with those results as the baseline.

## Sources

Read on 2026-12-21.

| Ref | Source |
|---|---|
| O1 | [Rules of Durable Objects](https://developers.cloudflare.com/durable-objects/best-practices/rules-of-durable-objects/) |
| O2 | [Durable Object state](https://developers.cloudflare.com/durable-objects/api/state/) |
| O3 | [Lifecycle](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/), [known issues](https://developers.cloudflare.com/durable-objects/platform/known-issues/) |
| O4 | [SQLite storage](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/) |
| O5 | [Automatic retries](https://developers.cloudflare.com/durable-objects/best-practices/automatic-retries/), [error handling](https://developers.cloudflare.com/durable-objects/best-practices/error-handling/) |
| O6 | Pricing: [Workers](https://developers.cloudflare.com/workers/platform/pricing/), [Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/), [Containers](https://developers.cloudflare.com/containers/pricing/) |
| O7 | Limits: [Workers](https://developers.cloudflare.com/workers/platform/limits/), [Durable Objects](https://developers.cloudflare.com/durable-objects/platform/limits/) |
| O8 | [Node.js compatibility](https://developers.cloudflare.com/workers/runtime-apis/nodejs/) |
| O9 | [Cloudflare MCP handler](https://developers.cloudflare.com/agents/api-reference/mcp-handler-api/) |
| O10 | npm: [@modelcontextprotocol/server](https://www.npmjs.com/package/@modelcontextprotocol/server), [agents](https://www.npmjs.com/package/agents), [google-auth-library](https://www.npmjs.com/package/google-auth-library), [@googleapis/sheets](https://www.npmjs.com/package/@googleapis/sheets) |
| O11 | [MCP Streamable HTTP, 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http) |
| O12 | [Sheets API limits](https://developers.google.com/workspace/sheets/api/limits) |
| O13 | [MCP authorization on Workers](https://developers.cloudflare.com/agents/model-context-protocol/protocol/authorization/) |
| O14 | [Durable Object code updates](https://developers.cloudflare.com/durable-objects/deployments/durable-objects-code-updates/) |
| O15 | [Rate limiting binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) |
| O16 | [Developer metadata](https://developers.google.com/workspace/sheets/api/reference/rest/v4/spreadsheets.developerMetadata) |

Spike evidence: [technical findings](technical-findings.md), [Phase E evaluation](phase-e-architecture-evaluation.md). Python Workers support for Durable Objects:
[examples](https://developers.cloudflare.com/workers/languages/python/examples/).

## Appendix: the probe

Throwaway code, kept outside the repository. One Windows laptop, Wrangler 4.176.1, compatibility date 2026-12-01. No Cloudflare account, no deployment, no
Google contact. The signing key was generated for the run and deleted.

- **Same design twice:** one Durable Object in TypeScript and one in Python, with the same journal, settling and scenarios, against one fake sheet.
- **MCP path:** TypeScript SDK 2.6.0 directly; Python SDK 1.30.0 through the spike's lifecycle adapter. Requests were raw HTTP. Real clients were tested earlier in the spike.
- **Restart:** the object was aborted 400 ms into an add whose row was set to appear 900 ms after the append was sent. The settling wait was 1.5 seconds.
- **Runs:** the suite ran twice. In the first run every Python test that read the journal back failed, because of a mistake in the probe's own row conversion. After the fix, all Python
  tests gave the results shown. TypeScript passed both times. Bundle sizes are from local dry runs with minification.
- **Not probed:** a real Google write, enhancement journalling, a queue limit, several isolates, or two overlapping instances.
