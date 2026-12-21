> **Historical investigation result. Not the current application implementation.**
>
> Copied unchanged below this notice on 2026-12-22 as evidence for [ADR-004](../decisions/ADR-004-durable-object-write-coordinator.md) and [ADR-005](../decisions/ADR-005-typescript-cloudflare-workers.md). Original location: `spikes/cloudflare-python-workers/findings/technical-findings.md`. Source: commit `5690f36` (branches `spike/issue-13-cloudflare-python-workers` and `test/issue-14-google-sheets-validation`).
>
> It records what the issue #13 and #14 spikes found or planned at the time. Statements such as "recommendation, not an approved decision" or "awaits confirmation" describe the status then; the approved decisions are the ADRs. Links to spike source files, and to documents not copied here, do not resolve in this branch. See the [evidence index](README.md).

---

# Technical findings: Python MCP server on Cloudflare Python Workers

Issue #13 spike. **Status: interim, covers Phases B1–D.** No Cloudflare deployment has been made, and this is not yet the viable / not viable recommendation, which belongs to Phase E.

## Summary

- One Streamable HTTP session manager can stay active across many requests in local workerd, in stateless mode
  with JSON responses. No Durable Object is needed for that.
- Stateful mode was **not safe** with SDK 1.23.1 on Workers: concurrent session starts could break the instance. That
  did not recur with 1.30.0, but the evidence is thin and stateful mode stays unsupported.
- B3 found and fixed one bug in the B2 adapter: a shutdown during a cold start rejected requests that had already
  been accepted.
  The owner has approved stateless mode only; stateful mode is **unsupported** on the target runtime with this SDK.
- Python 3.14 is required on Workers for the `mcp` package, and is the approved runtime.
- **Dependencies are clear of known advisories** (checked 2026-12-21), using `mcp` 1.30.0 and no `cryptography` on
  Workers. See [Dependency security](#dependency-security).
- **Not production-ready.** See [Production security blockers](#production-security-blockers).
- The Phase C Worker serves MCP in local workerd with no Durable Object or other binding.
- **Real MCP SDK clients work against it**, one or several at once, with no protocol state shared between them. See
  [Phase D](#phase-d-real-mcp-clients).
- **Request bodies are limited to 32 KiB before they are buffered.** See [Request-size protection](#request-size-protection).
- **Google service-account JWTs can be signed without `cryptography`**, using Web Crypto, and **Google accepts
  them**: local workerd obtained a real access token for a test service account. See [Token exchange experiment](#token-exchange-experiment).
- Everything here ran on one Windows machine. Production eviction, multiple isolates and real client disconnects
  are untested.

## How it was tested

| Environment | What it is | What it can show |
|---|---|---|
| CPython 3.14.4 | `uv run pytest`, in-process, no sockets | Adapter logic, ordering, cleanup, error handling |
| workerd, Pyodide Python 3.14.2 | `runtime_check/run.py` (adapter), `worker/check.py` (Worker) and `worker/client_check.py` (real clients), HTTP to local `wrangler dev` (Wrangler 4.176.1, workers-py 1.17.10) | Behaviour under Workers' per-request I/O rules |

A CPython pass is **not** evidence for Workers. Two problems in this spike passed on CPython and failed in
workerd: the first version of the B2 adapter, and concurrent stateful session starts.

## Test results

Latest run, with `mcp` 1.30.0 on 2026-12-21:

| Suite | Result |
|---|---|
| CPython, `uv run pytest` | **140 of 140** |
| workerd, Worker over raw HTTP, `worker/check.py` | **19 of 19** |
| workerd, real MCP clients, `worker/client_check.py` | **31 of 31** |
| workerd, lifecycle adapter and JWT probe, `runtime_check/run.py` | **24 of 24** |
| workerd, Google token exchange, `oauth_check/check.py` | **22 of 22**, 4 of them with a real test account (run by the owner) |

The table below covers the lifecycle scenarios from B1–B3. All results still hold with 1.30.0, except the last row.

| Scenario | CPython | workerd |
|---|---|---|
| Initial startup | Pass | Pass |
| Sequential requests on one lifecycle | Pass | Pass (20 requests) |
| Concurrent requests during cold start | Pass (up to 30) | Pass (20; and 8 during a 1 s startup) |
| Concurrent requests while running | Pass (20 inside a tool at once) | Pass (12 overlapping waiting calls) |
| Duplicate initialisation prevented | Pass | Pass (one instance created) |
| Graceful shutdown and cleanup | Pass (no tasks left) | Pass (state only; cleanup not measured) |
| Fresh app and session manager after shutdown | Pass (5 cycles, old managers freed) | Pass (5 cycles) |
| Startup exception | Pass | Not tested |
| Startup timeout | Pass | Pass (503, then recovery) |
| Exceptions during requests | Pass | Malformed input only |
| Shutdown while requests are running | Pass | Pass (4 drained, 3 new ones served) |
| Forced shutdown with a stuck request | Pass (request gets 500) | Pass (request gets 500) |
| Shutdown during cold start | Pass (after the B3 fix) | Not tested |
| Random mix of requests and shutdowns | Pass (10 seeds) | Not tested |
| Lifespan crash | Pass | Not tested |
| Stateful, basic session | Pass | Pass |
| Stateful, concurrent starts, setup waits | Pass | **Failed** with 1.23.1; passed once with 1.30.0 |

### Bug fixed in B3

A request accepted during a cold start could get a 503 if shutdown began before the request noticed that startup
had finished. In the reproduction, 6 of 7 accepted requests were rejected. The adapter now serves accepted
requests until draining ends. The new tests failed before the fix and pass after it.

## Lifecycle guarantees

These hold within one isolate, in stateless mode:

1. Each app's lifespan starts at most once, however many requests arrive together.
2. A `StreamableHTTPSessionManager` is never restarted. After a shutdown, failure or crash, the next request gets a
   new app, server and manager.
3. A failed request does not end the lifecycle or affect other requests.
4. A failed or stalled startup gives waiting requests a 503. The next request tries a fresh instance.
5. Graceful shutdown lets accepted requests finish, up to `shutdown_timeout` (5 s by default). Requests arriving
   meanwhile are served by a new instance.
6. Requests stuck beyond that limit are cut off with a 500.

**Not guaranteed:** that shutdown runs at all. We know of no hook that fires when Workers evicts an isolate, so
nothing important may depend on cleanup.

## CPython and workerd differences

| Behaviour | CPython | workerd |
|---|---|---|
| Background task waiting on a timer | Keeps running | Freezes when the request that started it ends |
| Background task waiting on a future | Keeps running | Survives; a later request can wake it |
| Request woken by another request | Works | Its next I/O fails: "Cannot perform I/O on behalf of a different request" |
| Request that can never finish | Waits forever | Cancelled by the runtime with a 500 |
| Request body | Reaches the app in pieces | `asgi.fetch` buffers all of it first, so an in-app limit does not save memory |
| RS256 signing | `cryptography` | Web Crypto only; it is asynchronous and exists only in workerd, so CPython tests cannot cover it |
| Per-request context (`scope["state"]`) | Not compared | Kept separate across 12 overlapping calls |
| Cloudflare's stock ASGI adapter | Not applicable | Restarts the lifespan per request, so request 2 gets a 500 |

The adapter therefore keeps timers out of the lifespan task, and requests poll shared state on their own timer. The
CRM server must follow the same rule: **a request must never wait on an `asyncio.Lock`, future or queue that
another request releases.** That includes the in-process write lock in the current design. It would not work as
is on Workers, even inside one isolate.

## Stateful mode risks

Observed with `mcp` 1.23.1. [What changed](#differences-from-mcp-1231) covers 1.30.0.

1. **Concurrent session starts break the instance (observed in workerd).** The SDK holds one lock across
   requests while a session starts. With a server lifespan that waits 0.3 s:

   | Step | Result |
   |---|---|
   | 3 starts, one at a time | 200, 200, 200 |
   | 6 concurrent starts | five 500s, one 200 |
   | 3 more, one at a time | 500, 500, 500 |
   | 3 more after shutdown and a fresh instance | 200, 200, 200 |

   An earlier run failed 17 of 18 concurrent starts. Without the wait, 10 concurrent starts succeeded, so a simple
   demo would not reveal this. Opening an API client during session setup would.
2. **Deleted sessions are never released (observed on CPython).** They stay registered until shutdown, so memory
   grows with every session.
3. **Sessions are lost** when an isolate is evicted, and are not shared between isolates. A client whose request
   reaches another isolate would get a 400.
4. **Overlapping calls in one session** worked (3 rounds of 6). They share one server task, so a call could still
   run in another request's I/O context. We did not reproduce that.

**Decision (owner, after B3):** stateless HTTP with JSON responses only. Stateful mode is unsupported on Workers with
`mcp` 1.23.1, and Durable Objects will not be introduced to work around it. The same slow session setup passed 8 of 8 concurrent
requests in stateless mode, which does not use that lock.

## Remaining limitations

- **Client disconnects:** the effect of real disconnects in production is unknown.
- **Forced shutdown in workerd** also logs a cross-request I/O error for the request it cuts off.
- **Host allowlist:** the SDK's default settings reject non-local hostnames with a 421. Phase C sets its own list.
- **Coordination between isolates** is not addressed. The in-memory counter is per isolate.

## Phase C: Cloudflare Worker

`worker/entry.py` is a `WorkerEntrypoint` that passes requests through Cloudflare's `asgi.fetch` to the B2
`LifecycleHost`. Each isolate creates one host, on its first valid request.

**Results:** 19 of 19 checks passed in workerd. CPython tests cover the configuration.

| Requirement | Evidence in workerd |
|---|---|
| B2 lifecycle works behind the entrypoint | 20 concurrent cold and 20 sequential requests shared one server |
| Stateless, JSON only | `initialize` returns `application/json` and no session ID; the Worker has no stateful option |
| No Durable Objects or bindings | The only configured value is the `ALLOWED_HOSTS` variable; a test fixes the whole config |
| Hostname validation | Listed hosts are served; other hosts, lookalikes and wrong ports get a 421; browser origins get a 403 |
| Closed by default | The committed config, and one with a wildcard host, answer 503 to every POST |
| Diagnostics inaccessible | The diagnostic code is not in the bundle. `/probe/*` gives 404 even with the diagnostic switch `RUNTIME_CHECK_LOCAL=1` set |
| Pinned dependencies | Installed packages match `pylock.toml` exactly: 26 packages, none extra or missing |

### What Phase C found

- **GET had to be blocked.** Even in stateless JSON mode, the SDK answers `GET /mcp` with an event stream. Without a
  guard it was still open when our 5 s test limit ended. The Worker accepts POST only and answers 405 otherwise.
- **Request memory was not bounded** (fixed in [Phase D](#request-size-protection)). SDK 1.30.0 answers 413 to a body over 4 MiB, but Cloudflare's `asgi.fetch`
  reads the whole body into memory before calling the app (seen in its source, workers-runtime-sdk 1.9.7). The
  SDK's limit saves parsing, not memory. An isolate has 128 MB, shared by all its requests. The Worker needed its own
  limit, before `asgi.fetch`.
- **Bundle size:** 11.8 MiB, or 3.0 MiB compressed; it was 19.2 and 5.3 MiB before `cryptography` was removed (local `wrangler deploy --dry-run`, nothing uploaded). It fits
  Cloudflare's published [64 MiB limit](https://developers.cloudflare.com/workers/platform/limits/). The same page
  limits startup to 1 second, which local runs cannot verify.
- **SDK log noise is gone.** The Worker check logged 60 `ClosedResourceError` tracebacks with 1.23.1 and none with
  1.30.0.
- **pywrangler resolves dependencies again on each sync.** `pylock.toml` holds versions steady but does not stop
  packages being added, so `check.py` compares the installed set with the manifest.

Not tested: deployment, several isolates, eviction, and cold start time in production.

## Phase D: real MCP clients

`worker/client_check.py` uses the SDK's own client (`ClientSession` over `streamable_http_client`) against local
workerd. **31 of 31 checks passed.** Checks that need a tool that waits use the diagnostic Worker.

| Scenario | Result |
|---|---|
| Initialisation | Protocol 2025-11-25, no session ID |
| Tool discovery and invocation | Both tools, with schemas, annotations and structured results |
| 20 sequential and 20 concurrent calls | All correct; no lost or repeated counter values |
| Invalid arguments (7 kinds) and an unknown tool | Error results; the counter did not change |
| Unknown method, prompt and resource | `McpError` in the client, which stays usable |
| Malformed traffic (raw HTTP) | Bad JSON, non-JSON-RPC, batch and unknown protocol version get a 400; a wrong `Accept` gets a 406 |
| Unknown session ID | Ignored and served, because stateless mode has no sessions. Unsupported stateful mode answers 404 |
| Worker stopped and started again | An idle client carried on without initialising again. The counter restarted at 1 |
| Worker stopped during a call | The client failed within 1 s and did not hang |
| Connecting while the Worker is down | Clean connection error |

### Several clients

Each client had its own TCP connections, transport and MCP session. All ran in one test process.

**Protocol level** (what belongs to one client):

- Two clients initialised together against a cold Worker, each with its own handshake.
- They made 50 concurrent calls while reusing the same 25 JSON-RPC ids. Every reply reached the right client.
- One negotiated protocol 2025-03-26 and the other 2025-11-25, alternating. Neither affected the other.
- In 12 overlapping calls that waited 0.3 s or more, each tool saw only its own request's context.

There is little to leak: in stateless mode the server keeps nothing about a client between requests.

**Application level** (what all clients share):

- Both clients saw one counter (1, then 2). This is by design, and it is **not** isolation: any state held in the
  server's memory is visible to every client of that isolate, and to no other isolate.
- Concurrent calls gave no lost updates because the increment never waits midway. A read, wait, then write
  sequence, which is what Google Sheets needs, has no such protection.

**Failure isolation:** a bystander client's calls all succeeded while others sent invalid arguments, malformed JSON
and an oversized request. Another client was served throughout 20 concurrent 5 MB uploads.

### What Phase D found

- **An HTTP error ends the SDK client's whole connection.** On any error status except 404, or a dropped connection,
  the Python client closes everything, including its other calls. A 413, 421 or 503 is therefore not a normal
  tool error to the user. Report expected failures, such as rate limits, as tool results where possible.
- **A client timeout does not stop the tool.** After the client gave up at 0.3 s, the 1 s tool still completed. A
  write can succeed after the client reports failure, so the approved idempotency key and re-read rules are needed.
- **Unknown methods return -32602** (invalid parameters), not the -32601 JSON-RPC defines. This is SDK behaviour.
- **Stateless limits:** no server-initiated messages. The SDK client opens its GET stream only when it has a session ID.

## Request-size protection

**Limit: 32 KiB (32,768 bytes) per request body**, in `src/request_limit.py`, called from `worker/entry.py` before
`asgi.fetch`. It is a constant, not a setting.

**Why 32 KiB:** it is the approved limit in the project's
[operational limits](../../../docs/requirements/operational-limits.md). The largest contact allowed there has about
2,700 characters of text, which fits even if JSON escapes every character to 6 bytes.

**How it works:**

1. A `Content-Length` over the limit is refused before any of the body is read.
2. Otherwise the body is read chunk by chunk and counted, because chunked requests declare no length. Reading stops at the
   first chunk that crosses the limit, and that chunk is not copied into Python.
3. A refusal is a 413 with a JSON-RPC error body. The log records sizes only, never content.

| Test in workerd | Result |
|---|---|
| Exactly 32,768 bytes, declared and chunked | 200 |
| 32,769 bytes, declared and chunked | 413 |
| 1 GiB declared, nothing sent | 413 in 0.01 s |
| Chunked, 64 KiB sent, never finished | 413 in 0.04 s |
| Most bytes received for any refused body, up to 20 MB | 36,858 (the limit plus one chunk of about 4 KiB) |
| Ten 20 MB uploads, five at a time: growth in workerd process memory | **+45 MB**; +228 MB on the diagnostic Worker, which has no limit |

The memory figures are one run of the whole local process, which includes Wrangler's proxy. They are not isolate memory.

**Remaining gaps:**

- **Large uploads may see a reset instead of the 413.** Answering early closes the connection while the client is still
  sending. Bodies up to 100 KB always got a clean 413 (48 of 48). From 300 KB the response body, and at 5 MB sometimes the
  whole response, could be lost. Reading the rest would fix that but let a sender hold the Worker, so we did not.
- **Wrangler's local proxy** sometimes turns that reset into its own 500. The Worker's log shows it refused every one.
- **No time limit on slow bodies.** A client can send a small body very slowly and keep a request open.
- **The limit is per request.** Many concurrent requests still add up. Rate limiting is not implemented.
- Cloudflare's own limit is [100 MB or more](https://developers.cloudflare.com/workers/platform/limits/), so it does
  not replace this one.

## Authentication architecture

Investigation only. **Nothing is implemented.** Three identities must stay separate:

| Identity | Question it answers | Source | Must never |
|---|---|---|---|
| MCP client | Which application is calling? | A shared bearer token, or the client ID in an OAuth token. `clientInfo` in `initialize` is self-declared and proves nothing | Be treated as a person |
| Human user | Who is asking? | The subject of a verified OAuth token. A shared token **cannot** supply it | Be taken from a tool argument or an unverified header |
| Google service account | Which identity edits the sheet? | A Worker secret | Reach the client, or be chosen by the caller |

**Where to authenticate:** in `worker/entry.py`, after the configuration check and before the body is read, so
unauthenticated callers cost as little as possible. Order: method, configuration, **authentication**, body limit,
MCP. Failures return a 401 with `WWW-Authenticate`. Every request must be checked: there is no session to remember a login.

**How to pass the user on:**

1. The entrypoint verifies the token and builds a small immutable `Principal` (client ID, optional user ID, scopes).
   The raw token goes no further.
2. An ASGI wrapper puts it in `scope["state"]`.
3. A tool reads it from `ctx.request_context.request.state` and passes it **as an explicit argument** to the application
   service, which stays free of MCP and HTTP code.
4. The Google adapter uses only the service account. The principal is for authorisation and audit logs.

Steps 2 and 3 were tried in workerd with an unauthenticated label: 12 overlapping calls from two clients each kept their
own value, before and after waiting. A `ContextVar` also worked. We prefer the explicit route: it is visible in
the code and does not depend on how the SDK starts its tasks. In stateful mode a context variable could belong to the
request that opened the session.

**Rules from the [MCP authorization specification](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization):**
a server must check that a token was issued for it, and must never forward the client's token to Google. With the SDK's
own bearer support, set `validate_token_resource=True`; it is off by default.

**Decision needed:** [ADR-002](../../../docs/architecture/decisions/ADR-002-authentication.md) approves one shared bearer
token, which identifies a client at most. That suits the demonstration. Knowing which person made a change needs OAuth and
a new ADR. Because all edits use one service account, Google's own history will never show the person either.

## Google authentication feasibility

**Signing without `cryptography` works in local workerd, and an isolated prototype is feasible.** This first probe did not
contact Google and used no real credentials. The [experiment](#token-exchange-experiment) below goes further.

| Step | What Google requires ([source](https://developers.google.com/identity/protocols/oauth2/service-account)) | Web Crypto | Tested |
|---|---|---|---|
| Load the key | `private_key` in the key file, an unencrypted PKCS#8 PEM | Remove the PEM wrapper, then `importKey("pkcs8")`, non-extractable, `sign` only | Yes; exporting it back fails |
| Build the JWT | Header `RS256`; claims `iss`, `scope`, `aud`, `iat`, `exp` (at most 1 hour) | Standard library only | Yes |
| Sign | RSASSA-PKCS1-v1_5 with SHA-256 | `crypto.subtle.sign` ([supported](https://developers.cloudflare.com/workers/runtime-apis/web-crypto/)) | Yes; `pyjwt` with `cryptography` verified it on CPython |
| Exchange | Form POST to `https://oauth2.googleapis.com/token`, returns a token for about 1 hour | Workers `fetch` | Mock here; Google in the experiment below |

The probe (`runtime_check/google_jwt.py`) used a 2048-bit key made for each run. The mock endpoint checked signature, audience
and expiry, and refused a JWT signed by a different key.

**Not established:** behaviour under clock skew, quotas and real outages, and CPU cost in production. The free plan allows 10 ms of CPU per request, which Python plus RSA signing may exceed.

**Design points for a prototype:**

- Cache the access token per isolate and renew it before it expires. A request that finds no token must fetch its own, never
  wait for another request's fetch, because of the [cross-request I/O rule](#cpython-and-workerd-differences).
- Keep the key in a Worker secret. Non-extractable protects only the imported key: the PEM text is still in the
  Worker's environment and briefly in Python memory.
- Fix the token URL in code. Do not take it from the key file or from input.
- Request the narrowest scope. `spreadsheets` covers every sheet shared with the account, so share only one.
- Google also accepts self-signed JWTs without an exchange for [some APIs](https://google.aip.dev/auth/4111). We did not
  check Sheets.

## Token exchange experiment

`oauth_check/` runs the whole flow in local workerd: load the key, sign with Web Crypto, exchange the JWT, read the
reply. It is a separate local-only Worker, not part of the deployable one, and returns token metadata, never the token.

| Question | Result |
|---|---|
| Web Crypto signs in the Worker, and the signature and claims are right | **Yes**, verified outside workerd by `pyjwt` |
| Outbound HTTPS from the Worker to Google works | **Yes**: `oauth2.googleapis.com` answered |
| Google refuses an account that does not exist | **Yes**: 400 `invalid_grant`, reported as such |
| Expiry is read correctly | **Yes**, with a mock reply and with Google's (3599 s) |
| Bad keys, HTTP errors, redirects, malformed replies, timeouts | **Handled**, each with a fixed error code |
| Secrets in replies or Wrangler's log | **None found** |
| **Google accepts the assertion and issues a token** | **Yes**, with a dedicated test account |
| **A Sheet that is not shared is refused** | **Yes**: 403 `PERMISSION_DENIED`, with no other reason given |

The 403 also shows that the Sheets API recognised the token: an invalid one gets a 401, and a wrong Sheet ID a 404.

**Limits of this evidence:** the live part is one run, on one machine, in local workerd. Reading a Sheet that *is* shared, and
any write, were not tried. Behaviour on deployed Workers, including CPU time, is still unknown.

**Choices made:**

- **Scope:** `spreadsheets.readonly`, enough for the boundary test. The CRM would need write access.
- **Key delivery:** `secrets.required` in `wrangler.jsonc` lets Wrangler read the key from its own process environment. It
  is never on a command line or copied to another file. The key file must be outside the repository; the check refuses one inside.
- **Errors:** only fixed codes, the HTTP status and known OAuth error names are reported. Google's description text is dropped.
- **Fixed token URL**, no redirects, and a 5 s timeout. `token_uri` in the key file is ignored.
- **Expiry** counts from before the request, and a token stops being used 60 s early.
- **A 403 alone does not prove the sharing boundary.** Google also answers 403 when the Sheets API is disabled or the scope
  is too narrow, so the check requires a plain `PERMISSION_DENIED` with no other reason attached.

**Not included:** caching, renewal and retries.

## Remaining production risks

Local workerd is one process on one machine. It **cannot** establish:

| Question | What we know locally | What is unknown |
|---|---|---|
| Isolate eviction | State is lost when the whole process stops, and idle clients recover | When and how often Cloudflare evicts, and what happens to calls in progress |
| Several isolates | Nothing: every test had one isolate per Worker | How requests are spread. Counters, caches, locks and rate limits would each exist per isolate |
| Client disconnects | A tool completed after its client dropped the connection, once | Cloudflare [says](https://developers.cloudflare.com/workers/platform/limits/) work may be cancelled on disconnect, so a write could stop halfway. The local result must not be relied on |
| Concurrency | Up to 20 overlapping requests in one isolate | Limits, ordering and fairness under real load. No ordering between isolates may be assumed |
| Resource limits | Not measured against the real limits | The 128 MB memory, CPU time and 1 s startup limits |

**Nothing here shows production readiness.**

## Dependencies

The two sets are locked separately and differ only where shown:

| Package | Local (`uv.lock`) | Workers (`pylock.toml`) |
|---|---|---|
| mcp | 1.30.0 | 1.30.0 |
| cryptography, cffi, pycparser | 51.0.1, 2.1.1, 3.12 | **Absent** |
| rpds-py | 2026.9.1 | **0.30.0** |
| pydantic-core | 2.50.5 | 2.50.5 |
| pydantic, starlette, sse-starlette, anyio, httpx, structlog | Same | Same |

- **Cause of the `rpds-py` difference:** Workers needs WebAssembly builds, and pywrangler picks the newest available. `uv.lock` has no
  influence on that choice.
- **Only local:** pytest and its dependencies, uvicorn, click, pywin32 and colorama. **Only on Workers:**
  workers-runtime-sdk 1.9.7.
- **Python 3.12 and 3.13 Workers runtimes:** `mcp` needs `pydantic>=2.11`, and no compatible `pydantic-core`
  build exists for them.

### Keeping versions reproducible

1. **Workers:** pywrangler writes `pylock.toml` with exact versions and hashes, and reuses an existing one. A copy is
   now kept in `runtime_check/pylock.toml`. Both workerd checks install from it and fail on any extra,
   missing or different package.
2. **Local:** `uv.lock`, checked with `uv run --locked`.
3. **Upgrades:** change both lockfiles together, then rerun every suite. The README has the steps.
4. **Tools:** Wrangler and workers-py are pinned in `runtime_check/local_workerd.py`. The compatibility date in
   each `wrangler.jsonc` selects the Python version.
5. **Rejected:** constraining local versions to match Workers. It would downgrade local `cryptography` to a
   vulnerable release.

## Dependency security

**Applied after Phase C, with the owner's approval:** `mcp` 1.23.1 → 1.30.0 in both sets, and `cryptography` removed
from the Workers set. No other package version changed.

Checked on 2026-12-21:

- **[OSV](https://osv.dev):** no advisories for any version in `uv.lock` or `pylock.toml`, or for workers-py 1.17.10.
- **SDK repository:** 12 published advisories, all fixed in 1.30.0 or earlier. This list matters because OSV did not
  return GHSA-fmmv-w9g8-j3gc for 1.23.1, so our earlier OSV-only review missed it.
- **`npm audit`:** none for Wrangler 4.176.1.

"No known advisories" describes that date only. Repeat both advisory checks before any deployment.

### Choice of SDK version

- The SDK's [security policy](https://github.com/modelcontextprotocol/python-sdk/blob/main/SECURITY.md) supports the
  newest 2.x release, and only the newest 1.x release for critical bug and security fixes.
- **1.30.0 is the newest 1.x release on PyPI.**
- **1.30.1 is about to replace it.** It was tagged on GitHub on 2026-12-21, but its PyPI publishing job was still
  waiting for approval, so it could not be pinned. Checked again at the end of Phase D: still not on PyPI, so it was not
  assessed or tested, and no version changed. Its notes list no advisory. It does stop unhandled server
  exception text from reaching clients, and fixes a crash when a cancellation races a response. Upgrade once it is
  published, because 1.30.0 then falls out of support.

### Advisories cleared by leaving `mcp` 1.23.1

| Advisory | Severity | Affects | Did it apply to this server? | Fixed in |
|---|---|---|---|---|
| GHSA-fmmv-w9g8-j3gc (CVE-2026-109527) | High | HTTP request bodies with no size limit | **Yes.** On Workers it needed our own limit too: see [Request-size protection](#request-size-protection) | 1.29.1 |
| GHSA-jpw9-pfvf-9f58 (CVE-2026-52869) | High | Stateful HTTP with authentication | No, stateless | 1.27.2 |
| GHSA-84m7-p3x7-pcfv (CVE-2026-59951) | High | Stateful HTTP: unlimited sessions | No, stateless | 1.30.0 |
| GHSA-hvrp-rf83-w775 (CVE-2026-52870) | High | Experimental tasks | No, not enabled | 1.27.2 |
| GHSA-vj7q-gjh5-988w (CVE-2026-59950) | High | WebSocket transport | No, not used | 1.28.1 |
| GHSA-w4fh-qvv9-3v23 (CVE-2026-116684) | Moderate | SDK bearer-token authentication | Not yet; relevant once authentication is added | 1.30.0 |
| GHSA-qx49-fqc8-xw99 (CVE-2026-115563) | High | OAuth client | No, client code | 1.30.0 |
| GHSA-5h93-6whr-6q8j (CVE-2026-116685) | Moderate | HTTP client redirects | No, client code | 1.30.0 |
| GHSA-rwrf-2pqf-9j8j (CVE-2026-116686) | Moderate | Client result validation | No, client code | 1.30.0 |

Severities are those in the SDK repository. For the bearer-token advisory, upgrading is not enough:
`validate_token_resource` must also be switched on.

### Differences from `mcp` 1.23.1

We sent the same 19 requests to both versions on CPython: three `initialize` calls, tool discovery and calls, and
invalid input, hosts, origins and methods. Fifteen responses were identical, including the tool schemas and the
421 and 403 refusals. Three of the other four differ only in the SDK version reported by `initialize`.

| Behaviour | 1.23.1 | 1.30.0 | Effect here |
|---|---|---|---|
| Request body over 4 MiB | Read and parsed, then 400 | 413 | New test and workerd check |
| Unknown session ID (stateful) | 400 | 404 | Test updated |
| Cancelled stateless request | Left three tasks until shutdown | No tasks left | Test now asserts there is no leak |
| Deleted stateful session | Registered until shutdown | Released | Test now asserts release |
| `ClosedResourceError` tracebacks in the Worker check | 60 | 0 | Real errors are now visible |
| 6 concurrent stateful starts with slow setup, workerd | Five 500s, then broken | All 200, in one run | None: stateful stays unsupported |
| Idle stateful sessions | Never expire | Expire after 30 minutes, at most 10,000 (release notes) | None |
| `streamablehttp_client` | Works | Works, but deprecated | One test warns. Phase D uses `streamable_http_client` |

No application code had to change.

### `cryptography` on Workers

- **Why it was removed:** the only build Workers can install is 47.0.0. It has three High advisories
  (GHSA-537c-gmf6-5ccf, GHSA-g6cj-pr64-35w5, GHSA-jwv3-5hgf-82ww) and one Moderate (GHSA-m2h6-j472-rp4c), and no
  fixed WebAssembly build exists.
- **How:** `exclude-dependencies` in the Worker manifest, in `runtime_check/local_workerd.py`. `cffi` and
  `pycparser` went with it, as nothing else needs them. Deleting entries from `pylock.toml` by hand does **not**
  work: pywrangler puts them back.
- **What asked for it:** only `mcp`, through `pyjwt[crypto]`. The one SDK module that imports `pyjwt` is an OAuth
  *client* extension, which this server never loads.
- **Evidence:** absent from `pylock.toml` and the installed files, and not importable inside workerd, where the
  package list equals the manifest exactly.
- **Local development keeps** `cryptography` 51.0.1, which has no known advisories. A CPython pass therefore does not
  prove that code works without it.

### Effect on Google service-account authentication

- **`google-auth` cannot be used as it is.** Its current release (2.63.7) requires `cryptography`.
- **`pyjwt` alone is not enough.** Without `cryptography` it offers only HMAC signing.
- **Web Crypto can do the signing.** See [Google authentication feasibility](#google-authentication-feasibility).

### Production security blockers

1. The server has no authentication. The [design](#authentication-architecture) needs the owner's review.
2. Google sign-in works only as a local experiment. Key storage, token caching and renewal are not designed.
3. There is no rate limit, and no time limit on slow request bodies.
4. `mcp` 1.30.1 is imminent and will be the only supported 1.x release.
5. The [production risks](#remaining-production-risks) above are untested.
