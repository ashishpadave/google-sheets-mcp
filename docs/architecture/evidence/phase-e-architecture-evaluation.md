> **Historical investigation result. Not the current application implementation.**
>
> Copied unchanged below this notice on 2026-12-22 as evidence for [ADR-004](../decisions/ADR-004-durable-object-write-coordinator.md) and [ADR-005](../decisions/ADR-005-typescript-cloudflare-workers.md). Original location: `spikes/cloudflare-python-workers/findings/phase-e-architecture-evaluation.md`. Source: never committed; preserved in stash `419c528` ("preserve: issue-14 findings docs") and in the backup taken on 2026-12-22.
>
> It records what the issue #13 and #14 spikes found or planned at the time. Statements such as "recommendation, not an approved decision" or "awaits confirmation" describe the status then; the approved decisions are the ADRs. Links to spike source files, and to documents not copied here, do not resolve in this branch. See the [evidence index](README.md).

---

# Phase E: architecture evaluation and recommendation

Issue #13 spike. Evaluated 2026-12-21 at commit `5690f36`. **This is a recommendation, not an approved decision.** It
changes no code, ADR or requirement.

Every important claim carries a label:

| Label | Meaning |
|---|---|
| **[D]** | Demonstrated: observed by running something in this spike |
| **[O]** | Official documentation, read on 2026-12-21. Numbers in brackets refer to [Sources](#sources) |
| **[I]** | Engineering inference from the evidence |
| **[U]** | Unverified assumption |

## 1. Executive summary

**Recommendation: retain Node.js/TypeScript, as one application instance in Docker. Do not adopt Python Workers.**

- **Python on Workers runs, but does not fit this CRM well.** The protocol, lifecycle and Google sign-in all work
  locally [D]. What is missing is what the CRM needs most: one writer at a time. Workers may use many isolates, and an
  in-process lock does not work there even within one isolate for Python [D].
- **The language choice is clear; the hosting choice is close.** Python Workers scores 2.65 out of 5. Docker scores
  4.00, and TypeScript on Workers scores 3.90. Python Workers is last under every weighting tried.
- **Docker wins the close call** because one process gives the approved write lock without extra parts, and because it
  needs no change to the approved requirements. A 0.10 difference would not justify a migration in either direction.
- **The approved design has one real gap: no host has been chosen.** The handoff rules out Docker, a laptop and a tunnel.
  If that still applies, use Option C, TypeScript on Workers with one Durable Object as the only writer.
- **Issue #13 verdict for Python Workers: viable with constraints.** The constraints are listed in
  [section 4](#option-b-python-on-cloudflare-workers).

**Decision needed from the owner:** where may the container run? See [section 8](#8-final-recommendation).

## 2. Original architectural baseline

The approved MVP 0.1 design is Node.js LTS, strict TypeScript, the official MCP TypeScript SDK over Streamable HTTP, Zod, the
Google APIs Node client, Vitest and Docker. It runs as **one instance** with an in-process write lock.

Sources: [architecture](../../../docs/architecture/architecture.md),
[ADR-001](../../../docs/architecture/decisions/ADR-001-streamable-http.md),
[ADR-002](../../../docs/architecture/decisions/ADR-002-authentication.md) and
[ADR-003](../../../docs/architecture/decisions/ADR-003-google-sheets-consistency.md). No application code exists for any option.

### Documentation conflicts

These are reported, not resolved.

| # | Conflict | Where |
|---|---|---|
| 1 | The README and handoff call Python on Workers the "approved direction" and "latest owner decision". The architecture, ADRs and requirements say Node.js/TypeScript | [README](../../../README.md), [handoff](../../../docs/handoff/NEW-CHAT-HANDOFF.md) |
| 2 | Issue #13 was last updated after both of those commits. It says it does **not** approve replacing the TypeScript design | Issue #13 |
| 3 | TypeScript and Docker are mandatory in FR-01, NFR-06, NFR-08 and AC-08. Any other choice needs a requirements change, not only an ADR | [Requirements](../../../docs/requirements/requirements.md) |
| 4 | The handoff excludes Docker, a laptop, Cloudflare Tunnel and Caddy. The architecture and ADR-001 depend on Docker, and on a tunnel and reverse proxy | Handoff, architecture |
| 5 | Issues #1, #2, #8 and #11 still specify TypeScript or Docker. The handoff asked for them to be changed to Python | GitHub Issues |
| 6 | The README keeps Durable Objects possible. The spike decided against them, but that decision covers the spike only | README, spike [CLAUDE.md](../CLAUDE.md) |
| 7 | The Phase E brief says nothing has been pushed. `07cc31f` and `22df2bb` **are on GitHub**; `72e36b6` and `5690f36` are local only | `git ls-remote` |

**Reading used here:** Issue #13 and the Phase E brief treat Node.js/TypeScript as the approved baseline, so this document does too.

## 3. Evaluation methodology

1. **Evidence first.** The spike's findings, the approved requirements and current official documentation were read before scoring.
2. **Spike results were re-run** on 2026-12-21, and all passed: 140 CPython tests, and 19, 24 and 31 checks in workerd [D].
   The Google sign-in suite was **not** re-run, because it contacts Google. Its live result is one earlier run by the owner.
3. **A small throwaway probe** filled two gaps: no evidence for Option C, and no Python cost figures. It ran in local workerd with a fake
   sheet, outside the repository. See the [appendix](#appendix-local-probe).
4. **Weights follow the approved requirements**, where data correctness is mandatory and performance targets are deferred.
5. **Sensitivity checks** test whether the ranking depends on the weights.
6. **Tie rule:** if two options are close, the approved baseline wins unless the challenger fixes something it cannot.

| Score | Meaning |
|---:|---|
| 5 | Met by standard means |
| 4 | Met, with a small gap |
| 3 | Achievable with custom or unverified work |
| 2 | Significant unresolved problem |
| 1 | Not met |

**Limits of the method:** the scores are one evaluator's judgement. No option has been deployed, and Option A has not been run at all.
Its scores rest on the maturity of its parts.

## 4. Option-by-option analysis

### MCP has changed since the design was approved

This affects every option:

- The current MCP specification is **2026-07-28**. It removes sessions and the `initialize` handshake, so every request stands
  alone [O1]. The "stateless or stateful" question is settled in favour of stateless.
- Both official SDKs now have a stable 2.x release: TypeScript 2.6.0 and Python 2.4.0 [O2, O3].
- **The spike used Python SDK 1.30.0.** The 1.x line receives only critical bug and security fixes [O4].
- **A dropped connection now means "cancel".** The server should stop work on that request [O5]. The previous version said the opposite.
  This matters for writes: see [section 6](#6-crm-specific-implications).

### Option A: Node.js/TypeScript in Docker

| Area | Assessment |
|---|---|
| MCP | The TypeScript SDK 2.x supports the current and earlier protocols [O2] |
| Google | The official client handles service-account sign-in and token renewal [I]. Current releases need Node 22 or later [O6] |
| Write coordination | One process means one lock, exactly as ADR-003 describes [I] |
| Runtime | No platform limit on CPU time. Memory is whatever the host provides [I] |
| Operations | Ordinary Node debugging, and the same image locally and in production [I]. The owner must patch and monitor the host, or pay for a managed one |

**Weaknesses:**

- **No host has been chosen**, and the most recent hosting note excludes the obvious ones.
- One instance means downtime during restarts and deployments.
- Deployments must stop the old instance before starting the new one. An overlap would create two writers [I].
- **None of this has been demonstrated in this project** [U].

### Option B: Python on Cloudflare Workers

| Demonstrated locally [D] | Not demonstrated |
|---|---|
| Stateless Streamable HTTP with real MCP clients | Anything on Cloudflare's real network |
| One application lifecycle across many requests | Eviction, several isolates, cold start time |
| Hostname checks and a 32 KiB body limit | Bearer authentication and rate limiting |
| JWT signing with Web Crypto; Google issued a token | Token caching and renewal |
| An unshared sheet is refused with a 403 | **Reading a shared sheet, or any write** |
| 26 pinned packages with no known advisories on 2026-12-21 | Python SDK 2.x on Workers |

**Constraints that would come with it:**

1. **No write coordination.** This is the main problem. It needs a Durable Object, which the spike decided against.
2. **A custom adapter.** `asgi_lifecycle.py` (322 lines) is needed because Cloudflare's own adapter restarts the application on each
   request. The project would own it.
3. **An unusual rule for all code:** no request may wait on something another request releases.
4. **No standard Google library.** `google-auth` needs `cryptography`, and its only Workers build is vulnerable.
5. **Two dependency lockfiles**, and tests that can pass on normal Python yet fail on Workers. This happened twice.
6. **Workers Paid is likely to be needed.** See [Cloudflare limits](#cloudflare-limits).

SDK 2.x might remove the need for the adapter, but this was not checked [U].

### Option C: TypeScript on Workers with one Durable Object

A Durable Object is a single, globally unique instance [O7]. All three tools would run on a Worker, and only the two writes would go
through one named object. This is the only alternative with a real advantage: it keeps the approved language, SDK and Zod,
and removes the need for a server.

| Question | Result in local workerd [D] |
|---|---|
| Does the TypeScript SDK 2.6.0 run without an adapter? | Yes, using its own `createMcpHandler` |
| Does it serve old and new clients? | Yes: protocols 2025-11-25 and 2026-07-28, and the Python 1.30.0 client |
| Bundle size | 733 KiB, against 11.8 MiB for the Python Worker |

**The Durable Object is not enough by itself.** Cloudflare warns that other requests can run while an object waits for `fetch()` [O7].
The probe sent 10 simultaneous adds with the same email address, twice for each design:

| Design | Rows written (should be 1) [D] |
|---|---:|
| Worker, no coordination | **10** |
| Durable Object, no queue | **10** |
| Durable Object with a queue inside it | 1 |
| Queue in the Worker's own memory | 1, but only because local workerd used one isolate. Not safe in production [I] |

**Weaknesses:**

- It needs changes to the requirements for Docker, the single instance and "no distributed lock".
- Google sign-in needs custom code, as in Option B, unless Google's Node library runs on Workers [U].
- When an object restarts, its unfinished requests may complete while a new object is already serving [O8]. Two writers could briefly overlap [I].

### Alternatives rejected

| Alternative | Why |
|---|---|
| Python Workers with a TypeScript Durable Object | Two languages and two toolchains, with no benefit over Option C |
| Python in Docker | Technically sound, but changes the approved language without solving a problem |
| A database beside or instead of the sheet | ADR-003 reserves this for stronger consistency needs, which do not exist yet |
| Google's own Sheets MCP server [O9] | It offers general spreadsheet editing and Drive scopes, which the project brief excludes. It is worth naming in the README, because reviewers will ask why this project exists |

### Cloudflare limits

These apply to Options B and C [O10, O11].

| Limit | Free | Paid ($5 a month minimum) |
|---|---|---|
| CPU time per request | **10 ms** | 30 s by default, up to 5 minutes |
| Memory per isolate, shared by its requests | 128 MB | 128 MB |
| Requests | 100,000 a day | 10 million a month included |
| Outbound requests per request | 50 | 10,000 |
| Outbound connections waiting at once | 6 | 6 |
| Start-up time | 1 s | 1 s |
| Incoming body | 100 MB on Cloudflare's Free and Pro plans | Same. Our limit is 32 KiB |
| Request duration | No limit while the client stays connected | Same |

- **CPU on the free plan.** A trivial tool call took 16 ms longer than a refused request in Python, and 4 ms in TypeScript [D]. That is
  elapsed time on one laptop, not Cloudflare CPU time. It suggests Python would often exceed 10 ms [I]. The handoff says the owner already has
  the Paid plan, so this rules out free hosting rather than Python.
- **Memory.** Cloudflare counts WebAssembly memory, so Python's own runtime uses part of the 128 MB [O10].
- **Large sheets.** For 5,000 contacts with every note at 2,000 characters (10.9 MB), a search took about 50 ms in TypeScript and 520 ms in
  Python. With 80-character notes (1.3 MB) it took 30 ms and 48 ms [D, local]. Both are usable, but memory use under the real limit is unknown.
- **Isolates.** Cloudflare gives no guarantee that two requests reach the same instance and advises against global state [O12].
- **Rate limits.** Cloudflare's built-in rate limiting is approximate and counts separately in each location [O13].

## 5. Weighted comparison matrix

| Criterion | Weight | A: Node, Docker | B: Python Workers | C: TypeScript Workers + DO |
|---|---:|---:|---:|---:|
| MCP support and SDK maturity | 10 | 5 | 3 | 5 |
| Google integration | 10 | 5 | 3 | 3 |
| Write coordination | 15 | 5 | 1 | 4 |
| Idempotency, retries, disconnects | 10 | 4 | 2 | 3 |
| CPU, memory and duration limits | 8 | 4 | 3 | 4 |
| Lifecycle and eviction | 7 | 3 | 2 | 4 |
| Secret management | 8 | 3 | 4 | 4 |
| Caller authentication, rate limits, audit | 7 | 4 | 3 | 3 |
| Cost and hosting fit | 7 | 2 | 5 | 5 |
| Deployment, development, troubleshooting | 8 | 3 | 2 | 4 |
| Maintainability and testability | 6 | 5 | 2 | 4 |
| Portfolio value | 4 | 3 | 4 | 4 |
| **Weighted score out of 5** | **100** | **4.00** | **2.65** | **3.90** |

### Why these scores

| Criterion | Reasoning |
|---|---|
| MCP and SDK | A and C use the current SDK. B was proven only on the maintenance line |
| Google | A uses the official client. B and C need their own signing and renewal code. B's signing is demonstrated; C's is not, though it can use the same Web Crypto method |
| Write coordination | A's lock is standard. C's queue worked in the probe, with the restart overlap open. B has nothing |
| Retries and disconnects | A's process keeps running after a disconnect. On Workers, work may be cancelled [O10]. C can finish it inside the object, but this is untested |
| Limits | A has no platform limits. C is small and fast. B shares 128 MB with the Python runtime |
| Lifecycle | A has downtime on restart. C needs no adapter. B depends on ours |
| Secrets | Workers has encrypted secrets built in. With A it depends on the host |
| Authentication | All three use the same bearer token and cannot identify a person. A's rate limiter works as approved; on Workers it would be per isolate |
| Cost and hosting | A has no host. B and C fit the existing plan |
| Deployment | A is familiar but needs a host to look after. C has one toolchain and no host. B has two lockfiles and tests that can mislead |
| Maintainability | A is ordinary code. C adds one platform concept. B adds a custom adapter and an unusual concurrency rule |
| Portfolio | B and C show edge deployment. A shows sound but common engineering |

### Sensitivity

| Change | A | B | C |
|---|---:|---:|---:|
| As weighted | **4.00** | 2.65 | 3.90 |
| All criteria equal | 3.83 | 2.83 | **3.92** |
| Double technical feasibility | **4.17** | 2.71 | 3.92 |
| Double CRM correctness | **4.12** | 2.40 | 3.84 |
| Double production runtime | **3.94** | 2.63 | 3.91 |
| Double security | **3.93** | 2.77 | 3.85 |
| Double operations | 3.81 | 2.75 | **3.97** |
| Double engineering and portfolio | **4.02** | 2.66 | 3.91 |
| A gets a suitable host (2 → 4) | **4.14** | 2.65 | 3.90 |
| B gets a Durable Object writer and SDK 2.x | **4.00** | 3.30 | 3.90 |

- **Python Workers is last every time**, even with its two largest gaps fixed.
- **A and C change places** when operations matter more, or when all criteria count equally. The matrix alone does not separate them.

## 6. CRM-specific implications

No change to the three tools is needed for any option.

| Tool | What matters |
|---|---|
| `search_contacts` | Read-only, so it is safe on any number of instances and safe to retry. It reads the whole sheet each time |
| `add_contact` | Checks, then appends. **Two at once can create duplicates.** It must run one at a time across the whole system |
| `enhance_contact` | Checks the fingerprint, then writes. It needs the same protection, or one update can silently overwrite another |

**Consistency**

- The approved idempotency key handles a retry *after* a write. It does not stop two simultaneous calls. Both protections are needed.
- No option protects against a person editing the sheet during a write. ADR-003 already accepts this.

**Client timeouts and disconnects**

- A tool kept running after its client gave up [D], so a write can succeed after the client reports a failure.
- Under the new specification a disconnect asks the server to stop [O5]. Rule for every option: **stop freely before the Google write is
  sent, never abandon it afterwards**, and rely on the re-read to settle the outcome [I].
- An HTTP error closes the Python SDK client's whole connection [D]. Report expected failures, including rate limits, as tool results.

**Protocol behaviour**

- Stateless requests need no session affinity. Replies reached the right client in 50 concurrent calls with reused request IDs [D, Option B only].
- `confirm: true` proves only that the client sent it. This is unchanged and already documented.

**Google integration**

| Topic | Assessment |
|---|---|
| Signing and token exchange | Google accepted a JWT signed with Web Crypto in local workerd [D] |
| Token caching and renewal | Not built. The official Node client should provide it for A [I]. B and C need one cache per isolate |
| Credential storage | Workers allows 5 KB per variable [O10], enough for a typical service-account key [I] |
| Shared sheet | **Reads and writes were never tested**, for any option |
| Permission | The test used the read-only scope. The CRM needs `spreadsheets`, which covers every sheet shared with the account, so share only one |
| Quota | 60 reads and 60 writes a minute per user, 300 per project [O14]. The service account is one user [I] |
| Failures | Sign-in errors were handled with fixed error codes [D]. Sheets API errors, quota responses and outages are untested |

**The approved rate limit has no quota margin.** 60 tool calls a minute, each reading the sheet once, uses all 60 reads. Retries and
re-reads would go over [I]. Google's own error handling will be exercised, so test it.

**Two gaps in the approved design**, independent of the platform:

1. **A late retry can report a false conflict.** If a contact is added, then enhanced, a retry of the original add finds different stored
   values and returns `IDEMPOTENCY_CONFLICT`, although the add succeeded.
2. **Search does not return `record_version`.** FR-08 allows a "fresh search/preview" after a stale update, but only the `add_contact`
   preview is documented as returning it.

**Security.** One shared token identifies no person and separates no tenants. This is approved in ADR-002, and tenants are out of scope. Knowing who made a
change needs OAuth and a new ADR, whichever option is chosen.

## 7. Production risks and unknowns

| Risk | Affects | What is known | How to settle it |
|---|---|---|---|
| No host chosen | A | Section 2, conflict 4 | Owner decision |
| Two instances during a deployment | A | Inferred | Stop-then-start deployment, tested once |
| Shared-sheet reads and writes | All | Never tested | Integration test on a synthetic sheet (Issue #4) |
| Behaviour of Google's quota and slow responses | All | Documented only | Failure tests with a fake API |
| Write cut off by a disconnect | B, C; A if the code obeys the cancel signal | Cloudflare may cancel work [O10] | Deployed test for B and C; a unit test for A |
| CPU use on Cloudflare | B, C | Local elapsed time only | Deploy and read the CPU metric |
| Memory with 5,000 contacts | B, C | The local run succeeded, but we did not check that the 128 MB limit applies locally | Deployed load test |
| Eviction, isolate count, cold starts | B, C | **Cannot be established locally** | Deployed test |
| Overlapping Durable Objects during a restart | C | Documented behaviour, consequence inferred | Deployed test |
| Python SDK 2.x on Workers | B | Not attempted | Repeat the spike with 2.x |

**Local workerd results do not show that B or C is ready for production.** Option A has no runtime evidence either.

## 8. Final recommendation

**Retain Node.js/TypeScript in Docker, with one instance.**

### Why it wins

1. **It meets the hardest requirement most simply.** One process and one lock match ADR-003 as written.
2. **It uses the official Google client**, so the project does not maintain its own sign-in code.
3. **It needs no change to approved requirements.** B and C both do.
4. **Option C is not better by enough.** It leads on operations and trails on Google integration and write safety.

### Why not Python Workers

The spike achieved its goal: it showed what is possible and what it costs. Python offers this CRM no feature that TypeScript lacks, and it adds a
custom adapter, a second lockfile, hand-written sign-in and an unsolved write problem. The spike remains useful as a portfolio piece in its own right.

### Assumptions that influence the decision

- Node.js/TypeScript is still the approved baseline, as Issue #13 says.
- A container host is acceptable to the owner.
- The project stays small: one sheet, one token and up to 5,000 contacts.
- Showing Python is not itself a goal. The handoff mentions an existing Python environment, but no requirement asks for it.

### Hosting

**Suggested first candidate: Cloudflare Containers.** It runs the same Docker image on the plan the handoff says the owner already has. An always-on instance of the
smallest size (256 MiB) would add about **$1.75 a month plus CPU use**, estimated from published prices [O15]. This has not been tested. Containers
are reached through a Worker and a Durable Object, and updates roll out gradually, so check that two instances never run together.

### What would change the recommendation

| If | Then |
|---|---|
| Docker or any container host is still ruled out | **Option C** |
| A deployed test shows Option C's writes are safe and Google's Node library runs on Workers | Option C becomes the better choice |
| Python becomes a goal of the project | Python in Docker, not Python Workers |
| Several people need to be identified, or stronger consistency is needed | Revisit ADR-002 and the use of Sheets first |

### Remaining risk in this recommendation

Option A wins partly on reputation rather than evidence from this project. Building it in the existing issue order tests that early: Issue #4 exercises
Google access before most of the CRM code exists. If the domain code stays separate from HTTP and Google code, as NFR-06 already requires, moving to
Option C later would mainly replace the entry point, the lock and the Google sign-in.

## 9. Proposed ADR changes

None is required to keep the approved architecture. If the owner accepts this recommendation, these would record it. **Nothing has been changed.**

| Document | Proposal |
|---|---|
| New ADR-004 | Record the runtime decision: Node.js/TypeScript kept, Python Workers rejected, Option C as the fallback |
| New ADR-005 | Record the hosting choice and the stop-then-start deployment rule |
| ADR-001 | Target MCP 2026-07-28 while still serving older clients, stateless only, SDK 2.x |
| ADR-003 | State the rule about not abandoning a write after a disconnect. Resolve the false-conflict gap |
| README and handoff | Correct the technology direction |

For Option C, FR-08, NFR-08, AC-05, AC-08 and sections 3 and 6 of the operational limits would need changes, as well as the ADRs.

## 10. Suggested next steps

Each step waits for the owner's approval.

1. **Decide where a container may run.** This confirms Option A or switches to Option C.
2. Accept or reject this recommendation, then close Issue #13 with the verdict *viable with constraints*.
3. Correct the README and handoff, and add the ADRs above.
4. Check that the chosen host never runs two instances during a deployment.
5. Start Issue #2, choosing SDK 2.x and Node 22 or later.
6. Bring one early shared-sheet read and write forward in Issue #4. No option has shown this yet.

## Sources

Read on 2026-12-21.

| Ref | Source |
|---|---|
| O1 | MCP: [versioning](https://modelcontextprotocol.io/specification/versioning), [2026-07-28 changelog](https://modelcontextprotocol.io/specification/2026-07-28/changelog) |
| O2 | [TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk), [npm](https://www.npmjs.com/package/@modelcontextprotocol/server) |
| O3 | [Python SDK on PyPI](https://pypi.org/project/mcp/) |
| O4 | [Python SDK security policy](https://github.com/modelcontextprotocol/python-sdk/blob/main/SECURITY.md) |
| O5 | Streamable HTTP: [2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http), [2025-11-25](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) |
| O6 | npm: [@googleapis/sheets](https://www.npmjs.com/package/@googleapis/sheets), [google-auth-library](https://www.npmjs.com/package/google-auth-library) |
| O7 | [Rules of Durable Objects](https://developers.cloudflare.com/durable-objects/best-practices/rules-of-durable-objects/) |
| O8 | [Durable Object lifecycle](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/) |
| O9 | [Google Sheets MCP server](https://developers.google.com/workspace/sheets/api/guides/configure-mcp-server) |
| O10 | [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) |
| O11 | [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) |
| O12 | [How Workers works](https://developers.cloudflare.com/workers/reference/how-workers-works/) |
| O13 | [Rate limiting binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) |
| O14 | [Sheets API limits](https://developers.google.com/workspace/sheets/api/limits) |
| O15 | [Containers pricing](https://developers.cloudflare.com/containers/pricing/), [Containers FAQ](https://developers.cloudflare.com/containers/faq/) |

Spike evidence: [technical findings](technical-findings.md), [spike README](../README.md).

## Appendix: local probe

Throwaway code, kept out of the repository. It ran on one Windows laptop with Wrangler 4.176.1, compatibility date 2026-12-01 and no Cloudflare
account or Google access.

- **Write test:** a fake sheet on localhost waited 50 ms on each read and write. Each design received 10 simultaneous "read, check, append"
  requests with one email address, in two rounds. Both rounds gave the same result.
- **Tool call cost:** median of 150 calls to an `echo` tool, minus the median of 150 refused requests. TypeScript 11.2 − 6.8 ms; Python 24.9 − 8.8 ms.
  The two servers use different SDK generations, so this compares the options as they stand, not the languages.
- **Search cost:** median of 9 searches over 5,000 synthetic contacts, including fetching them from the fake sheet.
- **Not measured:** Cloudflare CPU time, memory, cold starts, or more than one isolate.

The queue that prevented duplicates:

```ts
class Queue {
  tail: Promise<unknown> = Promise.resolve();
  run<T>(job: () => Promise<T>): Promise<T> {
    const result = this.tail.then(job, job);
    this.tail = result.catch(() => {});
    return result;
  }
}
export class Writer extends DurableObject {
  queue = new Queue();
  add(email: string) { return this.queue.run(() => checkThenAppend(email)); }
}
```
