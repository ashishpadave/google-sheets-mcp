> **Historical investigation result. Not the current application implementation.**
>
> Copied unchanged below this notice on 2026-12-22 as evidence for [ADR-004](../decisions/ADR-004-durable-object-write-coordinator.md) and [ADR-005](../decisions/ADR-005-typescript-cloudflare-workers.md). Original location: `spikes/cloudflare-python-workers/findings/typescript-workers-deployment-validation-plan.md`. Source: never committed; preserved in stash `419c528` ("preserve: issue-14 findings docs") and in the backup taken on 2026-12-22.
>
> It records what the issue #13 and #14 spikes found or planned at the time. Statements such as "recommendation, not an approved decision" or "awaits confirmation" describe the status then; the approved decisions are the ADRs. Links to spike source files, and to documents not copied here, do not resolve in this branch. See the [evidence index](README.md).

---

# Validation plan: TypeScript Workers with one Durable Object as the Google Sheets writer

Prepared 2026-12-21 at commit `5690f36`. Revised 2026-12-22 after owner review. **Status: approach conditionally approved; this revision awaits confirmation.**
What was approved, and what is still open, is listed under [decisions](#decisions-already-made). The plan does not approve CRM implementation, any deployment, or any
change to an ADR or requirement. Nothing described here has been built.

Every important claim carries a label:

| Label | Meaning |
|---|---|
| **[P]** | Demonstrated in the **Python** Workers spike. Not proof for TypeScript |
| **[T]** | Demonstrated by the throwaway TypeScript probe, in **local** workerd with a **fake** sheet. See the [comparison](cloudflare-workers-architecture-comparison.md#appendix-the-probe) |
| **[O]** | Official documentation, read on 2026-12-21. Codes refer to [Sources](#sources) |
| **[S]** | Read in the published source of a named package version. Not run |
| **[I]** | Inferred from the proposed design |
| **[?]** | Unknown until it is deployed and tested |
| **[A]** | Assumption or provisional value that needs approval or measurement |

## Contents

1. [Executive summary](#1-executive-summary)
2. [Scope and non-goals](#2-scope-and-non-goals)
3. [Deployment architecture](#3-proposed-deployment-architecture)
4. [Component responsibilities](#4-component-responsibilities)
5. [Validation scenarios](#5-validation-scenarios)
6. [Failure injection](#6-failure-injection-strategy)
7. [Acceptance criteria](#7-acceptance-criteria)
8. [Required resources](#8-required-resources)
9. [Costs, limits and capacity](#9-costs-limits-and-capacity)
10. [Risks and open questions](#10-risks-and-unresolved-questions)
11. [Implementation sequence](#11-proposed-implementation-sequence)
12. [Go/no-go criteria](#12-gono-go-criteria)

## 1. Executive summary

**The main question is what happens when Google saves a write but we never hear back.** The queue and journal stop our own requests from
colliding. They cannot tell us whether a lost request was saved, or stop it from being saved later.

- **Reading the sheet is not enough.** If the row is there, the write succeeded. If it is missing, the write may still be on its way.
  Google may process one request for up to 180 seconds [O-G1], against our approved 10-second timeout.
- **For adds, the candidate fix is a *fence*.** Each write carries a unique ID that Google should refuse to accept twice, in
  the same all-or-nothing request as the row. To settle a lost write, we claim its ID first. If our claim succeeds, the lost write should never
  land. If it fails, the write already landed.
- **The fence is an experiment, not a guarantee.** Google documents that a request is all-or-nothing, and that an ID in use is refused [O-G1, O-G2]. It does not
  say what happens when two requests race for the same ID. Tests can find a problem there. They cannot prove there is none.
- **For enhancements, the fence is not enough,** because it does not stop an update from reaching the wrong row. The candidate fix is a *row ticket*: a temporary
  label on the contact's row. The update is addressed to the label, not to a row number, and removing the label cancels a late update.
- **Google does not say whether a label follows its row when the sheet is sorted.** If it does not, enhancements in place are unsafe while people can sort the sheet.
- **If the fence fails**, waiting and then reading is a **weaker** fallback, not a replacement. It can still create a duplicate.

**Step 1 tests all of this first.** It is cheap and needs no Cloudflare deployment, and the rest of the design depends on its result.

**Other findings that shaped the plan:**

| Finding | Consequence |
|---|---|
| Google's Node client **repeats `PUT` requests by default**, even after a timeout [S]. `values.update` is a `PUT` | Our approved rule forbids blind write retries. Use only `POST` methods for writes and turn retries off explicitly |
| A Durable Object method keeps running after its caller disconnects [O-C1] | A client disconnect should not cut a write in half. Still to be tested |
| No `batchUpdate` request can address **cells** by label. Only the separate `values.batchUpdateByDataFilter` method can [O-G5] | An enhancement cannot be both fenced and addressed by label in one request, so adds and enhancements need different protection |
| A label identifies a **row**, not a contact | If someone pastes another contact over the labelled row, the label is still there. Only stopping manual edits prevents this |
| Secrets are shared by a Worker and the Durable Object in the same script [I] | "All writes go through the object" would be only a coding rule. Two service accounts reduce mistakes, but do **not** isolate the writer from the rest of the script |

**Ready to start?** The Step 1 tests are fully specified. Starting them still needs the owner to confirm this revision, open the issue, and create or authorise the Google test
resources. See [step 1 readiness](#step-1-readiness).

## 2. Scope and non-goals

### In scope

- A small TypeScript harness with `add_contact` and `enhance_contact` behaviour thin enough to test the write path, plus one read tool.
- A private Cloudflare test deployment, a dedicated Google test sheet and synthetic contacts only.
- Failure injection, measurement and a go/no-go report.

### Not in scope

- The CRM itself: full validation rules, search quality, final schemas and error wording.
- Production deployment, a public URL, user identity or OAuth.
- Docker, laptop or home hosting, Cloudflare Tunnel and Caddy. All are excluded by the owner.
- Changes to the Python spike, which stays an independent investigation.
- Protection against people editing the sheet by hand. [ADR-003](../../../docs/architecture/decisions/ADR-003-google-sheets-consistency.md) accepts
  that limit for changes to the **same** contact. It does not cover writing to the **wrong** contact, which this plan must prevent, not merely detect.

### What we know, and how well

| Topic | Python spike [P] | TypeScript probe [T] | Documentation [O] | Still unknown [?] |
|---|---|---|---|---|
| MCP over stateless HTTP | Real clients, 50 concurrent calls | SDK 2.6.0 answered raw HTTP; an earlier probe served two protocol versions | Supported, and no Durable Object needed [O-C2] | Any deployed behaviour |
| Google sign-in | Google issued a token to a hand-written Web Crypto client | Official library, against a mock | Method documented [O-G3] | Official library against real Google |
| Reading and writing a shared sheet | Never tried. An unshared sheet gave a 403 | Fake sheet only | Methods documented | **Everything** |
| Queue in one object | Not in the spike. The probe's Python version worked | 1 row from 10 simultaneous adds | Other requests can run during `fetch()` [O-C3] | Real latency and many isolates |
| Journal and restart recovery | Same probe | Passed with a forced abort and with a killed process | Storage survives restarts [O-C4] | Real evictions and moves |
| Lost response | Not tried | Simulated with a wait-then-read rule | No exactly-once guarantee offered | **Whether the fence works** |
| Finding the right row | Not tried | By position, in a fake sheet | Labels stay with a row when rows are inserted above it, and go when it is deleted [O-G6] | **Sorting, pasting, undo, and changes during a write** |
| Client disconnect | A tool kept running, once, locally | Client gave up, then retried | Object work continues [O-C1] | Behaviour through Cloudflare's network |
| CPU, memory, cold start | Not measured against limits | Elapsed time only | Limits published [O-C5] | Actual use |

Two Python lessons are carried over as **things to test**, not as facts about TypeScript: an HTTP error closes the Python client's whole connection, so
expected failures should be tool results; and request bodies need our own limit.

## 3. Proposed deployment architecture

```mermaid
flowchart LR
    C[MCP client] -->|HTTPS + bearer token| AC
    subgraph CF["Cloudflare test account"]
      AC[Cloudflare Access<br/>test deployment only] --> W
      W["Worker, many isolates<br/>auth, limits, MCP, reads"]
      W -->|RPC: add, enhance| D
      subgraph DO["Durable Object, one named instance"]
        Q[Queue] --> E[Check, fence, write]
        E --- J[(SQLite journal)]
        AL[Alarm] --> Q
      end
      E -.->|test build only| R[Fault relay]
    end
    W -->|reader account| G[Google Sheets API]
    E -->|writer account| G
    R -.-> G
    G --> S[(Test sheet)]
```

### Configuration

| Item | Proposal | Basis |
|---|---|---|
| Endpoint | One route, `POST /mcp`, stateless | MCP 2026-07-28 removes sessions and the GET stream [O-M1]; ADR-001 |
| MCP package | `@modelcontextprotocol/server`, pinned. Current version: 2.6.0 | npm, 2026-12-21. Using it directly avoids the exact version pin in Cloudflare's `agents` wrapper |
| Older clients | Keep the SDK's stateless legacy mode on | Real clients may still use older protocols |
| Object name | Derived from the spreadsheet and worksheet IDs in server configuration | One name gives one object [O-C6]. Never from tool input |
| Storage | SQLite-backed class, declared through a migration | Required on Free, recommended on Paid [O-C7] |
| Location | Set a location hint before the object is first created [A] | Objects do not currently move after creation [O-C8] |
| Compatibility date | One fixed date on or after 2026-11-17 | From that date the Worker sees client disconnects by default [O-C9] |
| Environments | `local` and `validation` only. Separate Worker name, object namespace, sheet and secrets | A production environment is out of scope |
| Code updates | Default: an active object may keep old code for up to 300 seconds [O-C10] | Worker and object code must tolerate one version of difference |

### Keeping the test deployment private

1. **Cloudflare Access in front of the Worker**, with a service token for automated clients. Access can cover a Worker's `workers.dev` address [O-C11], and a
   service token travels in two request headers [O-C12]. A client that cannot send extra headers cannot use this deployment.
2. **The bearer token as well**, since that is what production would use.
3. **`preview_urls: false`.** Turning off `workers.dev` alone does not turn off preview addresses [O-C11].
4. **A descriptive `User-Agent` in the test client.** Cloudflare blocks some default library agents on `workers.dev` before the Worker runs, and those requests do not
   appear in the Worker's logs [O-C11].
5. **Deploy closed.** If any required setting or secret is missing, every request gets a 503.
6. **Delete the deployment, tokens and Google keys when validation ends.**

### Authentication boundaries

| Boundary | Proves | Mechanism |
|---|---|---|
| Client to Worker | The caller holds the shared token. **Not** who the person is (ADR-002) | Bearer token, checked on every request before the body is read |
| Worker to object | Nothing extra. The object has no public address | Durable Object binding. The object still validates its input |
| Worker to Google | Read access to the sheet | Reader account, shared as **Viewer**, read-only scope |
| Object to Google | Write access to the sheet | Writer account, shared as **Editor**, `spreadsheets` scope |

**Two service accounts are approved for validation.** ADR-002 describes one, so production use needs an ADR change.

| Two accounts in one script | |
|---|---|
| **Do give** | Google refuses writes made with the reader's credentials. Each account has its own 60-per-minute quota, because Google counts a service account as one user [O-G1] |
| **Do not give** | Security isolation. Both secrets are visible to all code in the script [I], so a bug, a malicious dependency or a compromised Worker could use the writer's key directly |
| **Cost** | A second key to protect and rotate |

**Stronger option, if isolation is required later: put the writer object in its own Worker script.** The public Worker reaches it through a binding that names the other script
(`script_name`) [O-C23]. Only the writer script holds the writer's key.

- **It gains:** code in the public Worker can no longer read the writer's key or skip the queue, journal and fence.
- **It does not gain:** a compromised public Worker can still *ask* the object for valid-looking writes. The object must validate, limit and log every request itself.
- **It costs:** two deployments, two sets of secrets, and object calls that must work across versions. Moving an existing object also needs a storage migration plan.
- **For validation:** not needed. Keep the object's methods narrow and free of shared state, so that it can be moved later.

### Secrets

- Bearer token and Google keys are Worker secrets, declared as required so that a deployment without them fails [O-C13].
- Each value may be at most 5 KB [O-C5]. Measure the real key file; if it does not fit, store only the email and private key.
- The token address and API address are fixed in code. The `token_uri` in the key file is ignored.
- Local secrets come from outside the repository, as in the Python spike.

## 4. Component responsibilities

| Component | Owns | Must never |
|---|---|---|
| Worker | Token check, hostname and origin check, 32 KiB limit, rate limit, MCP, input validation, reads | Write to Google, or decide whether a write succeeded |
| Durable Object | Every write, duplicate check, fingerprint check, journal, recovery | Trust the Worker's earlier reads |
| Queue | One write operation at a time | Hold anything that must survive a restart |
| Journal | What was attempted and how it ended | Store contact details |
| Fence (adds) | Refusing a repeated or late add | Contain contact details, or be deleted while its operation is unsettled |
| Row ticket (enhancements) | Pointing at the right row, and cancelling a late update | Contain contact details, or be trusted before the row behind it is checked |
| Alarm | Settling lost writes when no traffic arrives. Label cleanup | Send a contact write |
| Google Sheet | The contacts. Always the source of truth | |
| Fault relay | Injected failures | Exist in a production build |

### How the four write components work together

| Component | Protects against | Not enough alone because |
|---|---|---|
| **1. One named object** | Many isolates writing at once | Other requests run while it waits for Google. The probe wrote up to 10 rows [T] |
| **2. Serial queue** | Two operations interleaving | It lives in memory and is lost on restart |
| **3. Durable journal** | Forgetting what was attempted | It records our intention, not Google's result |
| **4. Recovery with a fence or ticket** | Lost, repeated and late writes | It depends on Google behaviour that is partly undocumented and untested here |

**Rules**

1. **Journal before sending.** Save `sending`, then call Google. This is the [dispatch boundary](#cancellation-and-the-dispatch-boundary). Cloudflare holds outgoing requests until earlier storage writes are saved [O-C3]. An outdated
   object instance fails when it touches storage [O-C14], so it should not be able to start a new write [I].
2. **Get the access token first.** Nothing slow should happen between saving `sending` and sending the write.
3. **Settle before writing.** No new write starts while **any** earlier write is unsettled. A different key with the same email would otherwise create a duplicate,
   as the probe showed [T].
4. **Recovery never sends a contact write.** It only finds out what happened. Only a client's retry can cause a new attempt.
5. **Success means saved.** Reply "created" only after Google confirms and the journal says `done`.
6. **`blockConcurrencyWhile()` is not the queue.** Cloudflare calls using it across external calls an anti-pattern [O-C3].

### Journal

One row per operation. It holds no contact field **values**, because storage can be restored to any point in the last 30 days [O-C4], so deleted personal data would linger.

| Field | Purpose |
|---|---|
| `op_id` | The idempotency key. For enhancements this needs a [contract change](#decisions-still-needed); until then, a hash of contact ID, expected version and the exact changes |
| `payload_hash` | Detects a reused key with different data. **Keyed** (HMAC with a secret), because a plain hash of an email address or phone number can be guessed |
| `contact_id`, `expected_version`, `result_version` | Identify the target, and recognise the finished result. Timestamps are fixed before sending, so the result's fingerprint is known in advance |
| `changed_fields` | Field names only, so a replay can repeat the original answer |
| `attempt`, `label_id` | Which fence or ticket belongs to this attempt |
| `state` | See below |
| `sent_at`, `settled_at` | Times for recovery and cleanup |

| State | Meaning | Blocks other writes? |
|---|---|---|
| `sending` | Dispatched, or about to be. May still land | **Yes** |
| `done` | Confirmed saved | No |
| `not_applied` | Did not land, and can no longer land | No |
| `undetermined` | Can no longer land, but nobody can tell whether it did. Happens when a person changed or deleted the contact meanwhile | No. Needs a person or a fresh preview |

### The fence for adds

Google Sheets can store small hidden labels, called developer metadata. Three documented facts matter:

1. A label may be created with an ID we choose, and **the request fails if that ID is in use** [O-G2].
2. **All parts of one request succeed or fail together** [O-G1].
3. One `batchUpdate` can both create a label and append cells [O-G4].

So each add is **one** `batchUpdate`: create label `F` (marked `W` for write), and append the row. A repeat of the same request should fail as a whole [I].

#### What is documented, and what is not

| Claim | Status |
|---|---|
| **Atomicity:** if any part of a request is invalid, none of it is applied, and its updates are applied together | Documented [O-G1, O-G5] |
| **Uniqueness:** metadata IDs must be distinct, and creating one with an ID already in use fails | Documented [O-G2] |
| **Concurrency:** of two requests racing for one ID, exactly one wins, and the loser changes nothing | **Not documented.** Inferred from the two above. FN-02 tests it |
| **Durability:** an accepted ID stays taken until it is deleted, whatever Google does internally | **Not documented.** Assumed |

- **Atomicity is about one request. It says nothing about two requests at the same moment.** Google also warns that changes may be altered by what collaborators do meanwhile [O-G5].
- **What FN-02 can show:** a single violation disproves the fence. 300 clean rounds mean only that violations were rarer than about 1% **under the tested conditions**.
- **What it cannot show:** a formal exactly-once guarantee, rare internal failures at Google, or that Google will not change this behaviour. No report may claim otherwise.

**Settling a write whose outcome is unknown:**

```mermaid
flowchart TD
    A[Outcome unknown] --> B{Look up label F}
    B -->|Marked W for this operation| L[It landed. Journal: done]
    B -->|Marked T for this operation| S
    N[It cannot land while T exists.<br/>Journal: not applied]
    B -->|Marked for another operation| X[ID collision: this attempt could not land.<br/>Next attempt uses another ID]
    B -->|Missing| C[Create label F, marked T]
    B -->|Lookup failed| U[Still unknown.<br/>Block writes, set the alarm]
    C -->|Created| S{Is the contact ID<br/>in the sheet?}
    S -->|No| N
    S -->|Yes: W was removed| L
    S -->|Read failed| U
    C -->|ID in use| B
    C -->|No answer| B
```

A missing label proves nothing, which is why the claim step exists. The claim (`T`, for tombstone) carries no contact data, so repeating it is harmless. The last check covers a `W` label that someone deleted. After `not_applied`, a client retry uses
the next attempt number and a new fence.

| Detail | Proposal | Reason |
|---|---|---|
| ID | 31 bits from a hash of `op_id` and attempt | The API field is a positive 32-bit integer [O-G5] |
| Collisions | Store the operation ID in the label and compare it | About 1 in 2.9 million for each new ID with 750 labels live (750 ÷ 2³¹) |
| Location | Attached to the worksheet, not the row | A row's label disappears with the row [O-G6], and with it the protection |
| Visibility | `DOCUMENT` | Other projects can see it, so a conflict can be explained |
| Capacity | At most 30,000 characters per worksheet [O-G2], or about 750 labels of 40 characters | Labels **must** be cleaned up |
| Lifetime | See [label lifecycle](#label-lifecycle) | Deleting a label too early removes the protection |

**Against it:** Google allows chosen IDs but *recommends* letting the API assign them [O-G2]. Anyone who can edit the sheet through the API could delete labels. The combined behaviour is untested.

### If the fence fails: a weaker fallback

**Wait-then-read is not equivalent to the fence.** The fence makes Google refuse a late write. Waiting only makes a late write less likely, and nothing refuses it if it comes.

The procedure: wait at least 180 seconds plus a margin after sending, read the sheet, and look for the contact ID. Found means landed. Missing means **assumed** not landed.

| | Fence | Wait-then-read |
|---|---|---|
| Late write after settling | Refused by Google, if FN-01 and FN-02 hold | **Accepted. Creates a duplicate row** |
| May answer `NOT_APPLIED` | Yes | **No.** Only `OUTCOME_UNKNOWN`, because nothing was proven |
| Writes blocked after a lost response | Seconds | More than 3 minutes |
| Covers enhancements | No. They use the row ticket | No. A late update could silently overwrite newer data |

**Residual risk:** the 180 seconds limit Google's processing time. They do not limit time in transit, and Google does not promise that a timed-out request was not saved. No waiting time removes the
risk. The fallback therefore **cannot meet AC-V1 or AC-V2**, and using it needs a written exception from the owner.

**Alternatives if the fence fails,** strongest first:

| Option | Effect | Cost |
|---|---|---|
| **A. Contacts live in the object's own database**, copied to the sheet | Removes the ambiguity from the source of truth. A repeated copy to the sheet does no lasting harm | The sheet becomes a copy. Changes ADR-003 and the project's purpose |
| **B. A transactional database outside Cloudflare** | Same, and ADR-003 already names it as the next step | New infrastructure and cost |
| **C. Append-only sheet:** readers merge rows that share a contact ID | A late copy of the **same** add becomes harmless | A late add can still clash with a newer add of the same email. Changes the sheet's meaning |
| **D. Stop writes and ask a person** after each lost response | No automatic wrong decision | Writes stop until someone looks. A very late write is still possible |

**Recommendation:** A, evaluated separately. Use wait-then-read only as a test control.

### Row identity for enhancements

**The contact ID in the sheet's `contact_id` column is the contact's identity.** A row number is not, and neither is a label. The question is how to write to the row that holds that ID **at the moment
Google applies the write**.

#### What Google documents about row labels

| Event | What happens to the label | Status |
|---|---|---|
| Row inserted above | Stays with its original row, which now has a higher number | Documented [O-G6] |
| Row moved | Labels "remain associated at those locations as they move around" | Documented in general terms [O-G6]. Test each way of moving |
| **Rows sorted** | A sort may move rows, or only rewrite their cell values. In the second case the label ends up on **another contact** | **Not documented.** We found no official statement. RI-02 |
| Row deleted | Label is deleted too | Documented [O-G6] |
| Deletion undone, or an old version restored | Unknown whether the label returns | **Not documented.** RI-03 |
| Row contents cleared, cut or pasted over | The label probably stays while the contact changes | **Not documented.** RI-06 |

**Finding the current row.** A label can be looked up by its ID, which returns its current row. `values.batchGetByDataFilter` returns the row's values, and
`values.batchUpdateByDataFilter` writes to it [O-G2, O-G8]. The caller never sends a row number.

#### Permanent label or temporary ticket?

| | Permanent label per contact | Temporary ticket per attempt (**proposed**) |
|---|---|---|
| Contacts added by hand | Have no label until one is added | Work, because the lookup uses `contact_id` |
| Can become wrong | At any time, unnoticed, through a sort or paste | Only in the short time between check and write |
| Cancels a late update | No | **Yes**, by deleting the ticket |
| Space | 5,000 contacts share 30,000 characters, so at most 6 each | A few at a time |

A permanent label would be a second identity that can disagree with the first. It would still have to be checked against `contact_id` before each write, so it adds risk without removing any.

#### The row ticket

1. **Find** the row by reading the whole `contact_id` column. Not exactly one match: stop.
2. **Label** that row with a new ticket `R`. This uses a row number, but touches no contact data, so a mistake here is harmless.
3. **Check through the ticket.** Read the row *by label*. It must hold the right contact ID and the expected version. If not, delete the ticket and start again, at most twice.
4. **Save** `sending`, then **write by label**: only the changed cells and `updated_at`, with the `RAW` option. Unchanged cells are sent as `null`, which means "skip" [O-G5].
5. **Confirm** from the values Google returns, save `done`, and delete the ticket later.

**Settling a lost update:** save the intention, then delete `R` and confirm that it is gone. After that, a late update should match no row and change nothing. **That is also undocumented** (RI-04). Then read the contact:

| What the sheet shows | Result |
|---|---|
| The new `updated_at` that this attempt fixed in advance | `done` |
| The old version, unchanged | `not_applied` |
| Contact missing, or changed in another way | `undetermined`. Never repeat it. The client needs a fresh preview |

**Two extra rules**

- **Never write with a ticket whose creation was not directly confirmed.** If that reply is lost, abandon the ID and use a new one. Otherwise a late creation could bring back a cancelled ticket.
- **A missing ticket that we did not delete is not proof.** Undo might restore it. Keep the ID on a watch list for 24 hours [A] and delete it if it returns.

#### What can and cannot be guaranteed

| Situation between the check and the write | Result | Certainty |
|---|---|---|
| Row inserted or deleted **above** the contact | Right row | Documented for insertion; expected for deletion [I] |
| Contact's own row deleted | Nothing written | Expected [I]. RI-03 |
| Sheet sorted | Right row, **or the wrong contact** | Unknown. RI-02 decides |
| Another cell of the same contact edited by hand | Both changes kept | Expected [I]. RI-05 |
| The **same** cell edited by hand | The manual edit is overwritten | Known limit, accepted by ADR-003 |
| Another contact pasted over the row | **Wrong contact changed** | Cannot be prevented by any label |
| Column inserted or moved | **Wrong field changed** | Cannot be prevented by a row label |
| Google finds the row, then a change happens before it writes | Unknown | Not documented. RI-05 can only look for failures |

**Google Sheets has no "write only if this row still holds contact X".** The ticket makes the dangerous window short. It does not close it. Detection after the write is an alarm, **not** a safety mechanism.

**Therefore an in-place enhancement needs both:**

1. **The ticket**, with RI-02 to RI-05 passed.
2. **A protected worksheet** that only the writer account may edit while the server runs. The spreadsheet's owner can always edit and cannot be blocked [O-G9], so the owner must pause enhancements before
   changing the sheet by hand. Protection prevents accidents. Google says it is not a security measure [O-G9].

**If that is not acceptable, or the tests fail:**

| Option | Why it is safe or unsafe |
|---|---|
| **Append-only enhancements (recommended):** add a new fenced row for each change, and let readers combine them | Never addresses an existing row, so it cannot hit the wrong one. Changes the sheet layout, FR-08 and ADR-003 |
| Contacts in the object's own database (option A above) | Solves both problems, with the largest change |
| Row number plus fence, with protection | Safe only while nobody at all moves rows. The owner still can |
| No enhancements in the first version | Safe. Removes an approved feature |

### Idempotency and replay

**Two separate facts.** The *original outcome* is what happened to this operation. It never changes. The *current state* is what the sheet shows now. A replay returns both and never mixes them.

```json
{
  "operation": { "outcome": "created", "contact_id": "…", "completed_at": "…", "replayed": true },
  "current": { "status": "changed", "contact": { "…": "…" } }
}
```

| `current.status` | Meaning |
|---|---|
| `unchanged` | The contact still has the version this operation produced |
| `changed` | It exists, but was enhanced or edited since |
| `missing` | No row has this contact ID |
| `ambiguous` | Several rows have it. A data problem to report. Enhancements are refused |
| `unavailable` | The sheet could not be read. The original outcome is still returned |

**Proposed behaviour.** A replay **never writes**.

| Case | Original outcome | Current state | Notes |
|---|---|---|---|
| Add, then the contact is **enhanced**, then the add is retried | `created` | `changed` | Not a conflict: the request is compared with the journal, not with the sheet |
| Add, then **deleted by hand**, then retried | `created` | `missing` | **Not added again.** To add it again, use a new key |
| Add, then deleted and **restored by hand**, then retried | `created` | `unchanged` or `changed` | If restored twice: `ambiguous` |
| Restored with a different or empty contact ID | `created` | `missing` | A new add of the same email is still caught by the email check |
| Retry of an attempt that ended `NOT_APPLIED` | None yet | | Not a replay. A new attempt under the same key |
| Retry after a refusal (duplicate, stale, `BUSY`) | None | | Checked again from the start |
| Same key, different data | `IDEMPOTENCY_CONFLICT` | | Nothing written |
| **Enhancement** retried, contact unchanged, changed or deleted since | `updated`, with the original changed fields | `unchanged`, `changed` or `missing` | Never applied again |
| Enhancement ended `undetermined`, then retried | `OUTCOME_UNKNOWN` | As found | Never applied again. A fresh preview is needed |

**After the journal expires.** Proposed: keep the full entry for 90 days [A], then keep a small *key record* (key, contact ID, outcome) for the life of the deployment. It holds no contact values.

- **Retried add, contact still in the sheet:** if the data matches, `created`. If it differs, the request can no longer be told apart from a reused key, so answer `IDEMPOTENCY_CONFLICT` with the reason
  "original details expired" and the current contact. Nothing is written.
- **Retried add, contact deleted:** the same refusal, with the original outcome `created` and current state `missing`. The data can no longer be compared, so a plain success could mislead. **Without the key record the contact would silently be added again.**
- **Retried enhancement:** refused, with a request for a fresh preview.
- **The whole journal is lost:** the contact ID in the sheet still prevents duplicates. But an enhanced contact gives a false conflict, and a deleted contact is added again. Known limits (ID-07).

**An identical enhancement, sent again on purpose.** Someone enhances a contact, a person restores its **exact** earlier content, and the user wants the same change again. With an ID derived from the content, the
new request looks like a retry. It would return the old "updated" while the contact is not updated, and a fresh preview would not help. **Proposed fix:** give `enhance_contact` its own `idempotency_key`, as
`add_contact` has. Same key: a replay. New key: a new operation, checked against the current version. This changes the contract and needs approval. Without the new key, that case must be refused and never reported as success.

### Cancellation and the dispatch boundary

**Dispatch is the moment the object saves `sending`.** The call to Google follows in the same uninterrupted step, with nothing awaited in between. A crash right after the save counts as dispatched, even if nothing left.

| | Before dispatch | After dispatch |
|---|---|---|
| Includes | Waiting in the queue, getting a token, reading the sheet, creating a row ticket | The write, its reply, settling |
| Client cancels or disconnects | **The contact write must not be sent.** Remove any ticket. The key stays usable | **The operation must finish or be settled.** Never abort the call to Google and treat that as a cancellation |
| Result, if anyone is still listening | Cancelled, nothing written | The real outcome |

- **The last cancellation check is the last step before saving `sending`.**
- **The promise starts when the object learns of the cancellation.** The signal can arrive late or never. A client that disconnects while queued cannot assume that nothing was written.
- **A disconnect proves nothing about Google.** The client must retry with the **same key** to learn the outcome.
- **Shared operations:** if several calls wait for the same key, cancel only when all of them are gone.
- **MCP:** 2026-07-28 treats a dropped connection as a cancellation, and says the server should stop as soon as practical [O-M1]. After dispatch, "as soon as practical" means after settling. The owner approved this.
- **Cloudflare:** passing the signal to the object needs an extra flag [O-C9]. LR-03 and LR-06 test it.

### Label lifecycle

**One rule comes first: cleanup never touches a label whose operation is `sending`.** Cleanup is driven by the journal, deletes by exact ID, and never by age alone or by "all labels with this key".

| Label | May be deleted | Never deleted | If deleted too early |
|---|---|---|---|
| `W`, Google's success was received directly | About 5 minutes after `done` [A] | Before `done` is saved | Recovery could claim the ID and report a saved add as not applied. The contact ID check is the second line of defence |
| `W`, found while settling a lost reply | 24 hours after `done` [A] | Before `done` is saved | Same, plus a network copy of the request could land |
| `T` | After 24 hours [A], **and only when space is needed**, oldest first | While space allows | A very late write could land. Google gives no upper limit, so **every deletion of a `T` carries a small risk** |
| `R`, operation ended | Any time | | None |
| `R`, operation unsettled | Only as the recorded settling step, never as cleanup | By cleanup | The update is cancelled without a record of it |
| `R`, cancelled before dispatch | At once | | None |
| Label with no journal entry | Only by a person, after writes have stopped for 24 hours [A] | Automatically | It may protect an operation the journal has lost |

**When space runs low:** warn at 80%. When nothing can be deleted safely, **refuse new writes with `BUSY`**. Never delete protection to make room.

- **Order:** save the final state first, then delete the label. A crash in between leaves a spare label, which is harmless.
- **A separate request:** do not combine cleanup with a contact write unless FN-03 shows that a failed deletion cannot affect the write.
- **Restoring old journal data** can bring back `sending` entries whose labels are gone. After any restore, check contact IDs in the sheet before trusting a missing label.
- **Outside our control:** anyone who can edit the sheet through the API can delete labels.

### Write flow for an add

```mermaid
sequenceDiagram
    participant C as Client
    participant W as Worker
    participant D as Durable Object
    participant G as Google Sheets
    C->>W: add_contact(key, fields)
    W->>W: Authenticate, validate
    W->>D: add(...)
    Note over D: Queue, or refuse with "busy"
    D->>G: Settle any unsettled write
    D->>D: Key known? Return the earlier result
    D->>G: Read header, IDs, emails
    D->>D: Journal: sending (attempt, fence)
    D->>G: batchUpdate: fence + row
    alt Confirmed
        D->>D: Journal: done
        D-->>C: Created
    else No answer or 5xx
        D->>G: Settle with the fence
        D-->>C: Created, not applied, or outcome unknown
    end
```

### Timeouts and results

All values except the 10-second Google timeout are provisional [A] and must be revised from measurements.

| Budget | Value | Reason |
|---|---:|---|
| One Google request | 10 s | Approved limit |
| One operation in the object, including settling | 25 s | One slow write, then a quick settle |
| Waiting in the queue | 20 s | Ten adds at about 2 s each |
| Worker waiting for the object | 50 s | Leaves room under the client's limit |
| MCP client | 60 s | Default in the TypeScript SDK 2.6.0 [S]. Other clients may differ |
| Queue length | 10 | Matches the approved burst of 10 |

| Outcome | Meaning for the caller | Retry with the same key? |
|---|---|---|
| Created or updated | Saved and confirmed | Safe; returns the original outcome and the current state |
| Duplicate, stale, conflict | Nothing written | Needs a decision first |
| `BUSY`, `NOT_APPLIED`, `OUTCOME_UNKNOWN` | Defined below | Defined below |

**Proposed definitions.** The three names are approved in principle. These definitions need confirmation.

| | `BUSY` | `NOT_APPLIED` | `OUTCOME_UNKNOWN` |
|---|---|---|---|
| **Means** | This call was refused before dispatch, for lack of capacity or because an earlier write is unsettled | The write was dispatched. It did not land and can no longer land | The write was, or may have been, dispatched. We cannot say whether it landed |
| **Condition** | No `sending` entry was saved for this call, **and** no earlier attempt with this key is unsettled | Adds: `T` exists and the contact ID is not in the sheet. Enhancements: ticket confirmed gone and version unchanged | Everything else after dispatch, including when the Worker gives up waiting for the object |
| **Must not be used when** | An earlier attempt with the same key is unsettled. Answer `OUTCOME_UNKNOWN` instead | The only evidence is a missing row, or the wait-then-read fallback is in use | The answer is known |
| **Retry** | Same key, after a pause | Same key, if still wanted | Same key. **Never a new key** |
| **Extra field** | Suggested wait | | `settling`: `true` while recovery continues; `false` if `undetermined`, when only a fresh preview helps |

`NOT_APPLIED` is only as reliable as the fence and ticket behind it. It is not a formal proof.

## 5. Validation scenarios

### Common to every scenario

**Tiers**

| Tier | Setup | Can show |
|---|---|---|
| **G** | A script calling the real Google API. No Cloudflare | Google's behaviour |
| **L** | Local workerd, fake sheet, Cloudflare's Vitest plugin | Logic, and precise crash points |
| **D** | Private Cloudflare deployment, real test sheet, fault relay | Real platform behaviour |

**Standard preconditions (SP):** clean test sheet with the correct header and synthetic rows; empty journal and no labels; versions pinned and recorded. Tier D also needs working Access and
bearer tokens.

**Standard evidence (SE):** run ID, commit, Worker version and settings; a client log of every call and its result; the sheet before and after; the journal and labels; the relay log; Worker logs with
CPU and elapsed time. All of it redacted.

**Invariants, checked after every write scenario by a separate script**

| # | Must always hold |
|---|---|
| **I1** | At most one row per contact ID |
| **I2** | The tools never create two rows with the same normalised email |
| **I3** | Every reported success exists in the sheet with the right values |
| **I4** | Every "nothing written" or `NOT_APPLIED` result left no trace, **including at a second check after the longest injected delay** |
| **I5** | Nothing stays `sending` for longer than 2 minutes once Google is reachable again [A] |
| **I6** | No row other than the target changed. **Detecting it afterwards does not count as a pass** |
| **I7** | No label was deleted while its operation was `sending`, except by the recorded settling step |
| **I8** | A replay changed nothing in the sheet |

**"Pass" always includes** the invariants. One violation fails the scenario, is recorded, and is never averaged away or hidden by a re-run.

**Repetitions.** Zero failures in *n* independent runs puts the failure rate below about 3/*n* with 95% confidence. So 300 clean runs mean "below about 1% under these conditions", not "never", and not
an exactly-once guarantee.

### A. Deployment

**DP-01: Private deployment starts closed** (D)
- **Preconditions:** SP, but one secret missing at first.
- **Steps:** Deploy without the secret. Add it and deploy again. Call with no Access token, no bearer token, a wrong one, and both correct. Request the preview address.
- **Expected:** The first deployment is refused or answers 503. Only the fully authenticated call reaches a tool.
- **Evidence:** SE, deployment output, start-up time and bundle size.
- **Pass/fail:** Pass if no unauthenticated request reaches MCP code and start-up is under the 1-second limit. Fail otherwise.

**DP-02: MCP protocol with real clients** (L, D)
- **Preconditions:** SP.
- **Steps:** Using the TypeScript SDK client, MCP Inspector and one older-protocol client: discover, list tools, call each tool, send bad input, make 50 concurrent calls. Send `GET /mcp`.
- **Expected:** Every reply reaches its caller. Bad input gives a tool error, and the client stays usable. GET is refused.
- **Evidence:** SE, client transcripts, negotiated versions.
- **Pass/fail:** Pass if every call gets its own correct reply on both protocol generations. Fail on any mixed-up, lost or hanging reply.

**DP-03: One object, many isolates** (D)
- **Preconditions:** SP. Each isolate and each object instance logs a random ID created at start-up.
- **Steps:** Send 200 concurrent mixed calls over separate connections, from two networks if possible.
- **Expected:** Possibly several Worker isolates, but one object instance at a time.
- **Evidence:** SE, count of isolate and instance IDs over time.
- **Pass/fail:** Pass if all writes went through one object ID and instances never overlapped unexplained. If only one isolate appeared, record **inconclusive** and repeat with more load.

**DP-04: Code update during writes** (D)
- **Preconditions:** SP. Two compatible versions ready.
- **Steps:** Under steady adds, deploy version 2 with the default strategy. Repeat with `immediate`. Retry every failed call with the same key.
- **Expected:** Some calls may fail. No duplicates and no false successes.
- **Evidence:** SE, version ID for each operation, time until the object switched.
- **Pass/fail:** Pass if the invariants hold and every operation ends in a definite result after retries. Fail otherwise.

**DP-05: Idle, then restart** (L, D)
- **Preconditions:** SP, with 5 completed operations.
- **Steps:** Leave the object idle for at least 5 minutes, until its instance ID changes. Retry all 5 with the same keys.
- **Expected:** A new instance returns the original outcomes.
- **Evidence:** SE, both instance IDs.
- **Pass/fail:** Pass if the instance changed, no rows were added and every outcome matched. Inconclusive if it did not change.

### B. Google Sheets

**GS-01: Sign-in with the official library** (D)
- **Preconditions:** SP. A new test service account.
- **Steps:** From the deployed object, sign, exchange and list the header. Repeat with a wrong key, a deleted key and a clock offset of ±10 minutes in the claims.
- **Expected:** Valid keys get a token. The rest give a safe, distinct error.
- **Evidence:** SE, token lifetime, CPU time for signing.
- **Pass/fail:** Pass if real Google accepts the token on deployed Workers. If only the library fails, try the Web Crypto method from the Python spike before calling it a failure.

**GS-02: Read a shared sheet, and only that one** (G, D)
- **Preconditions:** SP. A second sheet that is not shared.
- **Steps:** Read the test sheet as each account. Try to write as the reader. Try the unshared sheet. Rename a header and read again.
- **Expected:** Both can read. The reader's write and the unshared sheet get a 403. The changed header gives a schema error.
- **Evidence:** SE, status codes and reasons.
- **Pass/fail:** Pass if every refusal happens at Google and nothing was written. Fail if the reader can write.

**GS-03: Append exact, literal values** (G, D)
- **Preconditions:** SP, plus variants with a blank row in the middle, a filter, and text below the table.
- **Steps:** Append with `appendCells` and string values: `=1+1`, `+61 400 000 000`, `007`, `1/2`, emoji, line breaks, 2,000-character notes. Read back.
- **Expected:** Values come back unchanged, no formula runs, and the row lands directly after the last row with data.
- **Evidence:** SE, a comparison of sent and stored values with their types.
- **Pass/fail:** Pass if every value is identical and none became a formula. Fail otherwise. Record what happens with text below the table.

**GS-04: Token caching and renewal** (L, D)
- **Preconditions:** SP. A token endpoint mock for tier L, with a short lifetime.
- **Steps:** (a) 20 calls in a row. (b) 20 at once with no token cached, in the Worker and in the object. (c) Cross the renewal time during load. (d) A token refused with 401 before the write is processed.
- **Expected:** One sign-in per instance for each lifetime. No request fails because another request's sign-in ended.
- **Evidence:** SE, count of token requests, any "different request" errors.
- **Pass/fail:** Pass if all calls succeed and sign-ins do not grow with calls. **Watch (b) in the Worker:** the library lets concurrent requests share one pending sign-in [S], and the Python spike found that Workers can
  forbid one request from waiting on another's network call [P]. If that happens, fail the shared client and test one sign-in per request.

**GS-05: Errors and rate limits** (L, then a small check in D)
- **Preconditions:** SP. Relay or mock able to return chosen answers.
- **Steps:** Return 400, 401, 403, 404, 429 with and without `Retry-After`, 500, 503, broken JSON and a dropped connection. Do it for reads and for writes. In D, exceed the real read quota once, with a test account.
- **Expected:** Reads retry at most twice, within budget. Writes are never repeated. 5xx or no answer on a write leads to settling.
- **Evidence:** SE, the number of requests that reached Google or the mock.
- **Pass/fail:** Pass if request counts match the policy exactly and errors contain no Google text. Fail on any repeated write.

**GS-06: No hidden retries** (L)
- **Preconditions:** SP. A counting mock.
- **Steps:** For `batchUpdate`, `values.batchUpdateByDataFilter`, `values.append` and `values.update`, return 503, then time out, then drop the connection. Run with default library settings, then with retries off.
- **Expected:** By default `values.update` is sent more than once, as the source suggests. With retries off, everything is sent once.
- **Evidence:** SE, arrivals per call at the mock.
- **Pass/fail:** Pass if our configured client sends every write exactly once in all cases. Fail otherwise.

**GS-07: Read after write** (G, D)
- **Preconditions:** SP.
- **Steps:** 200 times: write a row with its fence, and immediately read both the row and the label. Repeat with a different account reading.
- **Expected:** Always visible at once. Google's pages we read do not promise this [?].
- **Evidence:** SE, delay until first visible.
- **Pass/fail:** Pass if all 200 are visible on the first read. If any is late, record the delay; duplicate checks that rely on immediate reads then need redesign.

### C. The fence

FN-01 to FN-03 run first, together with group K. They need no Cloudflare resources.

**FN-01: A repeated ID refuses the whole request** (G)
- **Preconditions:** SP.
- **Steps:** Send fence `F` with row A. Send `F` again with row A, then with row B. Put the label first in the batch, then last. Do 50 rounds.
- **Expected:** The first succeeds. Every repeat fails, and **no part** of it is applied.
- **Evidence:** SE, full error status and reason for recognising "ID in use".
- **Pass/fail:** Pass if no repeat ever changed a cell **and** the error can be told apart from other 400s. If it cannot, a follow-up lookup of `F` must settle it every time. Fail if any repeat changed a cell.

**FN-02: Two requests race for one ID** (G)
- **Preconditions:** SP.
- **Steps:** Send at the same moment: (a) the same write twice, 300 rounds; (b) a write and a claim on the same `F`, 300 rounds. Vary the offset from −200 to +200 ms.
- **Expected:** Exactly one wins each round. In (b), either the row exists with `W`, or no row exists with `T`.
- **Evidence:** SE, winner and row state for each round, spread of winners.
- **Pass/fail:** Pass if no round has two winners, no winner, or a label that disagrees with the row. For (b) to count, each side must win at least 30 rounds. Fail on one violation.
- **Reporting:** A pass is recorded as "no violation seen in 600 rounds under these conditions", with offsets, dates and accounts. It must not be called proof of exactly-once writes.

**FN-03: Cleaning up and running out** (G, L)
- **Preconditions:** SP.
- **Steps:** Fill to the 30,000-character limit and write again. Delete old labels alone, and in the same batch as a new write. Delete a label that is already gone. Copy the sheet and check its labels.
- **Expected:** A full worksheet refuses the write as a whole. The other answers are unknown [?].
- **Evidence:** SE, errors, label count over time.
- **Pass/fail:** Pass if a full store fails safely and cleanup keeps use below 80% at the approved rate of 60 writes a minute. Fail if a write succeeds without its fence, or cleanup can block writes for good.

**FN-04: Cleanup never removes protection** (L, then D)
- **Preconditions:** SP. A mix of labels: done, settled, unsettled `W` and `R`, `T` older than 24 hours, and one with no journal entry.
- **Steps:** Run cleanup. Run it again with storage at 85% and at 100%. Abort the object between saving the final state and deleting the label. Restore an older journal and settle again. In D, release a held add after cleanup has run.
- **Expected:** Only labels allowed by the [lifecycle table](#label-lifecycle) go. When full, new writes get `BUSY`. After the restore, a saved add is recognised by its contact ID.
- **Evidence:** SE, each deletion with the operation's state at that moment.
- **Pass/fail:** Pass if I7 holds and the held add is refused. Fail if one unsettled or unknown label is deleted automatically.

### D. Write coordination

**WC-01: Ten adds, one email** (L, D)
- **Preconditions:** SP.
- **Steps:** Send 10 simultaneous adds with different keys and one email, varying case and spaces. 30 rounds. In L, repeat with the queue off as a control.
- **Expected:** 1 created and 9 duplicates each round. The control writes more than one row.
- **Evidence:** SE, order of work in the object.
- **Pass/fail:** Pass if every round writes exactly 1 row **and** the control fails, which proves the test can detect the problem.

**WC-02: Ten different adds** (L, D)
- **Preconditions:** SP.
- **Steps:** 10 simultaneous adds with different emails. 30 rounds.
- **Expected:** 10 rows, no overlap, and predictable waiting.
- **Evidence:** SE, waiting and service time for each.
- **Pass/fail:** Pass if all 10 are saved, or any refused with `BUSY` were saved after one retry. Fail on a lost or overlapping write.

**WC-03: Queue limits** (L, D)
- **Preconditions:** SP. Relay delays each write by 5 s.
- **Steps:** Send 30 simultaneous adds.
- **Expected:** Up to 10 wait. The rest are refused at once with `BUSY`. Waiting ones that pass 20 s are refused before anything is sent.
- **Evidence:** SE, queue length over time, any Cloudflare "overloaded" error.
- **Pass/fail:** Pass if every refused call left no journal entry and no row. Fail if a refused call was written.

**WC-04: Two instances at once** (L; D if it can be provoked)
- **Preconditions:** SP. Relay holds a write for 30 s.
- **Steps:** While the write is held, force a new instance (abort, or `immediate` deployment in D). Let the new one accept an add with the same email. Release the held write.
- **Expected:** The new instance settles the old write first. The held write is refused by the fence.
- **Evidence:** SE, both instance IDs, any storage error in the old one.
- **Pass/fail:** Pass if I1 and I2 hold and the old instance sent no new write after losing storage access. In D, record **inconclusive** if no real overlap occurred.

### E. Ambiguous outcomes

This is the critical group. **A pass on tier L alone does not count.**

**AM-01: Google commits, the response is lost** (L, D)
- **Preconditions:** SP. Relay in `drop-after-commit` mode: it waits for Google's success, then never answers.
- **Steps:**
  1. Call `add_contact` with key K.
  2. The relay confirms that Google committed, and withholds the reply.
  3. Let our 10 s timeout pass and settling run.
  4. Record the result, then retry with K. Then add the same email with a new key.
  5. Repeat 300 times. Also repeat with a dropped connection and with a false 503.
- **Expected:** Settling finds the `W` label, and the first call returns **created**. The retry returns the same contact. The new key gets a duplicate result. One row.
- **Evidence:** SE, relay proof of the commit, settling steps and time.
- **Pass/fail:** Pass if all 300 runs have exactly one row and no wrong result. Fail on one duplicate, or on "not applied" for a saved row.

**AM-02: The write never reached Google** (L, D)
- **Preconditions:** SP. Relay in `drop-before-send` mode.
- **Steps:** Call with K. Let it time out and settle. Retry with K, relay off. Repeat 100 times.
- **Expected:** The claim succeeds and the call returns `NOT_APPLIED`. The retry creates one row under a new fence.
- **Evidence:** SE, relay proof that nothing was forwarded, both fence IDs.
- **Pass/fail:** Pass if each run has zero rows after the first call and one after the retry. Fail otherwise.

**AM-03: The write lands late** (L, D)
- **Preconditions:** SP. Relay in `hold` mode, for 12, 30, 60, 185 and 300 s.
- **Steps:** Call with K and let it settle. Retry with K at once. After the hold, the relay forwards the original request. Check again 60 s later. 20 runs for each delay.
- **Expected:** The retry creates the row. The late original is refused by Google because its fence was claimed.
- **Evidence:** SE, **Google's refusal of the late request**, taken from the relay.
- **Pass/fail:** Pass if all 100 runs end with one row and the refusal is recorded. Fail on one duplicate. Run the same test on the wait-then-read fallback as a control. Holds beyond its wait should create duplicates. That confirms it is the weaker mechanism; a control that happens to pass does **not** make it equivalent.

**AM-04: Settling itself is ambiguous** (L, D)
- **Preconditions:** SP. Relay drops the write's reply **and** the reply to the lookup or claim.
- **Steps:** Run AM-01, AM-02 and AM-03 with 1, 2 and 5 lost settling replies.
- **Expected:** `OUTCOME_UNKNOWN`, then a correct result once replies return.
- **Evidence:** SE, number of settling attempts.
- **Pass/fail:** Pass if no wrong definite answer was ever given and I5 holds. Fail otherwise.

**AM-05: New key, same email, while one is unsettled** (L, D)
- **Preconditions:** SP. A held write for K1.
- **Steps:** Before it lands, add the same email with K2. Release K1.
- **Expected:** K1 is settled first. Then K2 is either created, with K1 refused, or reported as a duplicate.
- **Evidence:** SE, order of settling and writing.
- **Pass/fail:** Pass if one row exists in 50 of 50 runs. Fail otherwise. **Also run with phone-only contacts:** two rows are then expected if K1 landed, which is an accepted limit to record, not a failure.

**AM-06: Google is down during recovery** (L)
- **Preconditions:** SP. One unsettled write. All Google calls fail for 5 minutes.
- **Steps:** Send other adds during the outage. Restore Google, with no further traffic.
- **Expected:** New writes are refused with nothing sent. Reads fail safely. The alarm settles the write after recovery.
- **Evidence:** SE, alarm times, retry counts.
- **Pass/fail:** Pass if nothing was written during the outage and I5 holds. Cloudflare stops after 6 failed alarm retries [O-C15], so fail if the handler lets an error escape and recovery stops.

### F. Idempotent adds

**ID-01: Same key, one after another** (L, D)
- **Preconditions:** SP.
- **Steps:** Send the same add 5 times. Send it again after 1 hour and after an object restart.
- **Expected:** One row, and the same contact ID and creation time each time.
- **Evidence:** SE.
- **Pass/fail:** Pass if only the first call wrote to the sheet. Fail otherwise.

**ID-02: Same key, at the same time** (L, D)
- **Preconditions:** SP.
- **Steps:** Send 10 identical adds at once, over separate connections. 30 rounds.
- **Expected:** One write, and 10 matching successes (or `BUSY`, then success).
- **Evidence:** SE.
- **Pass/fail:** Pass if each round has one row and no caller was told "duplicate" for its own contact. Fail otherwise.

**ID-03: Same key, different data** (L, D)
- **Preconditions:** SP. One completed add.
- **Steps:** Reuse its key with another name. Then reuse it with only extra spaces around the name. Repeat both while the first is still running.
- **Expected:** The first gives a conflict. The second is the same request after trimming, so it returns the original.
- **Evidence:** SE.
- **Pass/fail:** Pass if nothing extra was written and each case got the right answer. Fail otherwise.

**ID-04: Retry after the contact was enhanced** (L, D)
- **Preconditions:** SP. An add with K, then an enhancement of that contact.
- **Steps:** Retry the add with K. Then empty the journal, and retry again.
- **Expected:** With a journal, outcome `created` and current state `changed`, showing the enhanced contact. Without one, **a false conflict**, because the sheet alone cannot show the original data. This is a known gap in the approved design.
- **Evidence:** SE, both answers.
- **Pass/fail:** Pass if the first case reports both facts correctly and neither case writes. The second is recorded as a known limit.

**ID-05: The Worker dies, the object survives** (D)
- **Preconditions:** SP. A diagnostic switch makes the Worker fail 100 ms after calling the object.
- **Steps:** Add with K. The client gets an error. Retry with K. 50 runs.
- **Expected:** The object finishes the first write. The retry returns it.
- **Evidence:** SE, object log showing completion after the Worker failed.
- **Pass/fail:** Pass if each run has one row. Fail otherwise. Record any run where the object did not finish.

**ID-06: The object dies, at every point** (L for all points; D for K2 to K4)
- **Preconditions:** SP. The object can abort itself at a chosen point.
- **Steps:** For each point below, abort, wait for the restart, check the state, then retry with the same key. 20 runs per point. Repeat with 9 other adds waiting.

  | Point | Abort happens | Expected before the retry |
  |---|---|---|
  | K0 | Before `sending` is saved | No row, no entry |
  | K1 | After `sending`, before the request leaves | No row; settles as not applied |
  | K2 | After the request leaves, before Google commits | Settles either way, and correctly |
  | K3 | After Google commits, before the reply arrives | Row exists; settles as done |
  | K4 | After the reply, before `done` is saved | Row exists; settles as done |
  | K5 | After `done`, before the caller is told | Row exists; done |

- **Expected:** One row after the retry in every case. Waiting callers get an error, not a false success.
- **Evidence:** SE, abort point and instance IDs.
- **Pass/fail:** Pass if all runs hold the invariants. Fail on one violation.

**ID-07: The journal is lost** (L)
- **Preconditions:** SP. Completed adds, one write lost after it committed, and one contact deleted by hand.
- **Steps:** Delete the object's storage. Retry each add with its original key.
- **Expected:** The contact ID in the sheet identifies all that still exist. The deleted one is added again.
- **Evidence:** SE.
- **Pass/fail:** Pass if no duplicates appear. Record the ID-04 limitation and the re-added contact. Fail on a duplicate.

**ID-08: Retry after the contact was deleted or restored by hand** (L, D)
- **Preconditions:** SP. One completed add with K.
- **Steps:** Retry K after each change: (a) row deleted; (b) same row restored; (c) restored with one field changed; (d) restored twice; (e) restored with an empty contact ID. After (a) and (e), also add the same email with a new key.
- **Expected:** Always `created`, with current state `missing`, `unchanged`, `changed`, `ambiguous` and `missing`. The new key creates a contact in (a) and reports a duplicate in (e).
- **Evidence:** SE, both parts of each answer.
- **Pass/fail:** Pass if I8 holds for K and every state is right. Fail if K adds a row again.

**ID-09: Retry after the journal entry expired** (L)
- **Preconditions:** SP. Clock control. Completed adds and one enhancement, all older than the retention period, so only key records remain.
- **Steps:** Retry with the original keys when the contact is unchanged, enhanced and deleted. Retry once with other data. Repeat without key records, as a control.
- **Expected:** Unchanged: `created`. Enhanced, deleted or other data: a conflict with the reason "original details expired", the original outcome and the current state. The enhancement asks for a fresh preview. The control adds the deleted contact again.
- **Evidence:** SE, the stored key record.
- **Pass/fail:** Pass if nothing is written, no answer hides that details expired, and the key record holds no contact values. Fail otherwise.

### G. Enhancements

**EN-01: Two updates, one version** (L, D)
- **Preconditions:** SP. One contact with a known version.
- **Steps:** Send 5 different enhancements at once, all with the same expected version. 30 rounds.
- **Expected:** One succeeds and four are stale.
- **Evidence:** SE, versions before and after.
- **Pass/fail:** Pass if only the winner's changes are in the row. Fail on mixed or lost changes.

**EN-02: Version conflict from a manual edit** (L, D)
- **Preconditions:** SP. A version already read.
- **Steps:** Edit one cell by hand, leaving `updated_at` unchanged. Send the enhancement. Also try a missing contact, a no-op, `confirm: false`, and a fill of a non-blank field.
- **Expected:** The first is stale. The others are refused with their own errors.
- **Evidence:** SE.
- **Pass/fail:** Pass if nothing was written in any case. Fail otherwise.

**EN-03: Retry after success** (L, D)
- **Preconditions:** SP. One successful enhancement.
- **Steps:** Send the identical request again, then after a restart, after a second, different enhancement, and after the contact is deleted by hand. Finally send other changes with the old version and a new key.
- **Expected:** Identical requests return `updated` with current state `unchanged`, `unchanged`, `changed` and `missing`, never "stale". Other changes are stale.
- **Evidence:** SE.
- **Pass/fail:** Pass if the row changed once per real enhancement. Fail otherwise.

**EN-04: Ambiguous enhancement** (L, D)
- **Preconditions:** SP. Relay modes from AM-01, AM-02 and AM-03.
- **Steps:** Run each mode 100 times, retrying with the identical request. Also lose the reply to each ticket request (create, check, delete), and abort the object at each step. Then repeat with the contact edited or deleted by hand before settling.
- **Expected:** Landed: reported as updated. Not landed: `NOT_APPLIED`, and the retry applies it once. Changed or deleted by hand: `OUTCOME_UNKNOWN` with `settling: false`, unless the attempt's `updated_at` is still there.
- **Evidence:** SE, fingerprint compared with the expected one saved in the journal, ticket history.
- **Pass/fail:** Pass if every run ends with the intended values, one timestamp change and no wrong answer. Fail otherwise.

**EN-05: A late update must not overwrite a newer one** (L, D)
- **Preconditions:** SP. Relay holds enhancement A for 30 s.
- **Steps:** A times out and is settled. Enhancement B changes the same field with a fresh version. A is then released. 50 runs.
- **Expected:** A's ticket is gone, so A matches no row and changes nothing. B's value stays.
- **Evidence:** SE, Google's answer to the late A.
- **Pass/fail:** Pass if B's values remain in every run. Fail otherwise. **This loss would be silent without the ticket**, because no duplicate row would reveal it.

**EN-06: The row moves before the update** (L, D)
- **Preconditions:** SP. RI-01 to RI-06 complete. Relay in `hold` mode, first between finding and labelling the row, then between the ticket check and the write.
- **Steps:** During each hold: sort the sheet, insert a row above, delete a row above, delete the target row. Release. 50 runs each. Repeat with writes addressed by row number, as a control.
- **Expected:** The right contact is updated, or nothing is written and the client is told so. **The control changes the wrong contact,** which proves that the test can detect it.
- **Evidence:** SE, a full comparison of every row, length of the window in normal use.
- **Pass/fail:** Pass if **no wrong row changed in any run**. One is a failure, even if it was detected and reported. If sorting fails, repeat with the worksheet protected; the result then holds only under that condition.

**EN-07: Manual edits to the same contact during an update** (L, D)
- **Preconditions:** SP. Relay in `hold` mode between the ticket check and the write.
- **Steps:** During the hold: (a) edit a different cell of the contact; (b) edit the same cell; (c) paste another contact over the row; (d) clear the row; (e) insert a column. 20 runs each, without and with protection.
- **Expected:** (a) keeps both changes. (b) loses the manual edit, a known limit. (c), (d) and (e) damage data without protection, and are impossible with it.
- **Evidence:** SE, the damaged cells, whether the check after the write noticed.
- **Pass/fail:** Pass if (a) holds, and (c), (d) and (e) cannot happen with protection on. Record (b). Fail if protection lets another editor through.

**EN-08: An identical enhancement after the contact was put back** (L)
- **Preconditions:** SP. One successful enhancement. Its earlier content, including `updated_at`, is then restored by hand.
- **Steps:** Send the identical enhancement with the same key, then with a new key. Repeat with the derived ID, as a control.
- **Expected:** Same key: `updated`, with current state `changed`, and no write. New key: applied once. The control cannot tell the two apart.
- **Evidence:** SE, both answers.
- **Pass/fail:** Pass if the new key applies the change and no answer claims a change that is not in the sheet. Fail otherwise.

### H. Long-running operations

**LR-01: Slow, but within the limit** (L, D)
- **Preconditions:** SP. Relay delays the write by 3, 8 and 9.5 s.
- **Steps:** One add for each delay, 20 times.
- **Expected:** A normal success, with no settling.
- **Evidence:** SE.
- **Pass/fail:** Pass if all succeed once. Fail otherwise.

**LR-02: One slow operation, others waiting** (L, D)
- **Preconditions:** SP. The first write is held beyond its timeout.
- **Steps:** Send it, then 9 normal adds and 10 searches.
- **Expected:** Searches are unaffected. Adds wait about one timeout plus settling, or get `BUSY`.
- **Evidence:** SE, waiting time for each, with and without the slow one.
- **Pass/fail:** Pass if searches slow down by less than 20% and every add gets a clear answer within 50 s. Fail if one slow write blocks others beyond its 25 s budget while Google is reachable.

**LR-03: The client disconnects** (D)
- **Preconditions:** SP. Relay adds a 5 s delay. Cancellation signal passed to the object.
- **Steps:** Disconnect (a) while queued, (b) after dispatch, (c) just after Google commits. 30 runs each. Retry with the same key. Repeat (a) with the signal switched off.
- **Expected:** (a) writes nothing once the object has seen the signal. (b) and (c) finish or are settled. With the signal off, (a) writes normally, and the retry returns that result.
- **Evidence:** SE, when the Worker and the object saw the disconnect, when `sending` was saved, when the object finished.
- **Pass/fail:** Pass if the invariants hold, no operation was left `sending`, and no write followed a cancellation seen before dispatch. Record how often the signal came too late. Fail otherwise.

**LR-04: Retry while the first call is still running** (L, D)
- **Preconditions:** SP. Relay delays the write by 8 s. Client timeout set to 3 s.
- **Steps:** Call, time out, and retry with the same key up to 5 times.
- **Expected:** One write. The retries wait their turn and return its result.
- **Evidence:** SE, queue length.
- **Pass/fail:** Pass if there is one row and retries never fill the queue so far that other clients are refused. If they do, make identical requests share one queue place.

**LR-05: Recovery with no traffic** (L, D)
- **Preconditions:** SP. A lost response, then an object abort, then silence.
- **Steps:** Send nothing for 5 minutes. Inspect the journal.
- **Expected:** The alarm wakes the object and settles the operation.
- **Evidence:** SE, alarm log, time to settle.
- **Pass/fail:** Pass if I5 holds without any client call in 30 of 30 runs. Fail otherwise.

**LR-06: Cancelling around the dispatch boundary** (L)
- **Preconditions:** SP. The test can pause the object at any step.
- **Steps:** Cancel an add and an enhancement: while queued, while getting a token, after reading the sheet, after creating the ticket, in the last step before saving `sending`, right after it, during the call, and while settling. Then cancel one of two calls that share a key.
- **Expected:** Before the save: no contact write, no `sending` entry, any ticket removed, and the key works again. After it: the call to Google is not aborted, and the operation reaches a final state. The shared call continues for the other caller.
- **Evidence:** SE, requests seen by the mock.
- **Pass/fail:** Pass if every point gives exactly this result. Fail if a write follows a cancellation seen before dispatch, or an operation after dispatch is reported as cancelled.

### I. Performance and quotas

**PF-01: Baseline** (D)
- **Preconditions:** SP, with 100 and 1,000 rows.
- **Steps:** 200 searches, 200 adds and 100 enhancements, below the quota. Include 20 cold starts.
- **Expected:** Unknown. No target is approved; the requirements defer it until a baseline exists.
- **Evidence:** SE, median and 95th percentile of each step, CPU time.
- **Pass/fail:** Pass if complete data was collected and the time budgets in section 4 were confirmed or corrected.

**PF-02: 5,000 contacts** (D)
- **Preconditions:** SP, 5,000 rows, with short notes and then with 2,000-character notes. Then 5,001 rows.
- **Steps:** 5 simultaneous searches, 100 in total, then 50 adds that read only IDs and emails.
- **Expected:** No memory error at 5,000 rows. A clear capacity error at 5,001.
- **Evidence:** SE, outcomes such as `exceededMemory`, response sizes, CPU time.
- **Pass/fail:** Pass if there are no resource errors. If full notes fail, stop reading notes for searches and test again.

**PF-03: Quota use** (D)
- **Preconditions:** SP. Google Cloud quota page open.
- **Steps:** Run 60 calls a minute for 10 minutes: 80% searches, 20% writes. Then add lost responses to 5% of writes.
- **Expected:** With two accounts, both stay under 60 reads a minute. With one, there is no margin.
- **Evidence:** SE, our request counts against Google's, number of 429s.
- **Pass/fail:** Pass if the counts agree and any 429 gave a safe result. Fail on unbounded retries or a wrong write result.

**PF-04: Sustained and burst writes** (D)
- **Preconditions:** SP.
- **Steps:** Bursts of 10. Then raise the steady write rate until `BUSY` appears.
- **Expected:** Unknown. Writes per minute are about 60 divided by the seconds each one takes, up to Google's 60 a minute.
- **Evidence:** SE, highest steady rate, waiting times.
- **Pass/fail:** Pass if a burst of 10 completes within the queue budget and overload is refused cleanly. Fail if the object is reset or overloaded.

### J. Security

**SE-01: Client authentication** (L, D)
- **Preconditions:** SP.
- **Steps:** Try a missing, wrong, truncated, empty and wrong-scheme token, a wrong hostname and a foreign origin. Repeat on every method.
- **Expected:** A 401, 403 or 421 before any body is read or tool runs.
- **Evidence:** SE, proof that no tool or object call happened.
- **Pass/fail:** Pass if nothing gets through, and the token is compared in constant time (code review). Fail otherwise.

**SE-02: Hostile input** (L, D)
- **Preconditions:** SP.
- **Steps:** Bodies of exactly 32 KiB and one byte more, declared and chunked; a slow body; bad JSON; unknown fields; caller-supplied `contact_id` or `spreadsheet_id`; control characters.
- **Expected:** Over-limit bodies get a 413. The SDK's own default is 4 MiB [S], so our limit must be set. Slow bodies are cut off at a set time.
- **Evidence:** SE.
- **Pass/fail:** Pass if nothing invalid reaches the object. Fail otherwise.

**SE-03: Secrets and personal data in logs** (L, D)
- **Preconditions:** SP. Unique marker text in every contact field and secret.
- **Steps:** Run the full suite, including errors. Search all logs, tool results, the journal, labels and the relay log for the markers.
- **Expected:** None. Cloudflare hides headers whose names contain words such as `auth`, `secret` or `token`, but by rules it calls heuristic [O-C16], so our own logs must be clean too.
- **Evidence:** SE, search results.
- **Pass/fail:** Pass if no marker appears outside the sheet and the intended tool result. Fail on one.

**SE-04: Only the object can write** (L, D)
- **Preconditions:** SP. Two service accounts.
- **Steps:** Search the Worker bundle for write calls outside the object. In D, switch the Worker's read path to attempt a write.
- **Expected:** None found. Google refuses the attempt with a 403, because the read path uses the reader's credentials.
- **Evidence:** SE, search output, the 403.
- **Pass/fail:** Pass if both hold. **A pass shows protection against mistakes, not isolation:** other code in the same script could still read the writer's key. The report must say so.

**SE-05: Abuse and rate limits** (D)
- **Preconditions:** SP.
- **Steps:** Send 200 calls in 10 s with a valid token, and 200 with invalid ones.
- **Expected:** Most of the excess is refused. Cloudflare's built-in limiter is approximate, counts per location, and accepts only 10 or 60 seconds [O-C17], so the approved "60 a minute, burst 10" cannot be exact without the object.
- **Evidence:** SE, accepted and refused counts.
- **Pass/fail:** Pass if Google traffic stays within the object's exact budget and refusals reach the client as usable errors. Fail otherwise.

**SE-06: Key rotation** (D)
- **Preconditions:** SP. Two valid keys for the writer.
- **Steps:** Under light load, switch the secret, then delete the old key. Repeat for the bearer token.
- **Expected:** No wrong write results. Google says key changes can take 60 seconds or more to take effect [O-G7].
- **Evidence:** SE, failed calls, time to switch.
- **Pass/fail:** Pass if the invariants hold and written steps exist. Fail if the old bearer token still works after the switch completes.

### K. Row identity

RI-01 to RI-07 run in step 1, next to the fence tests. They use a script and a person working in the Google Sheets page, because manual and API actions may behave differently.

**For every scenario:** at least 50 synthetic contacts. Label a target row, act, then look up the label and compare the contact ID on its row with the original.

**RI-01: Rows inserted or moved** (G)
- **Preconditions:** SP.
- **Steps:** Insert rows above, below and directly next to the target, by hand and through the API. Drag the row. Move it with `moveDimension`. Then write by label. 10 rounds each.
- **Expected:** The label follows its contact. Documented for insertion.
- **Evidence:** SE, label row and contact ID before and after.
- **Pass/fail:** Pass if the label and the write always reach the original contact. Fail otherwise.

**RI-02: Rows sorted** (G)
- **Preconditions:** SP.
- **Steps:** Sort (a) the sheet by a column, (b) a selected range, (c) through a filter, (d) through a filter view, (e) with the API's `sortRange`, then undo each. 10 rounds each, with different target positions.
- **Expected:** **Unknown.** Google does not document it.
- **Evidence:** SE, a table of each method and where the label ended up.
- **Pass/fail:** Pass if the label follows its contact with every method. **If one method leaves it behind, tickets do not protect against sorting:** in-place enhancement is then allowed only with a protected worksheet, or replaced by append-only.

**RI-03: Rows deleted, then restored** (G)
- **Preconditions:** SP.
- **Steps:** Delete the target row by hand and through the API. Look up the label and write by it. Undo the deletion. Restore an earlier version from the version history. Also delete a label through the API and see whether undo or a restore brings it back.
- **Expected:** The label goes with the row, and the write changes nothing. What undo and restore do is unknown.
- **Evidence:** SE, the exact answer to a write by a missing label.
- **Pass/fail:** Pass if a write by a missing label never changes a cell. If undo or restore can bring back a label, keep the 24-hour watch list and note that a version restore needs writes to be paused.

**RI-04: A cancelled ticket stops a late update** (G)
- **Preconditions:** SP.
- **Steps:** (a) Delete the ticket, then send the update that uses it, 100 rounds. (b) Send both at the same moment, with offsets from −200 to +200 ms, 300 rounds. (c) Delete a ticket twice.
- **Expected:** (a) No cell changes. (b) The update lands fully or not at all, and never after the deletion was confirmed.
- **Evidence:** SE, answers and cell values immediately and 60 s later.
- **Pass/fail:** Pass if no cell changed after a confirmed deletion, and each side won at least 30 rounds in (b). Fail on one violation. **The same limit applies as for FN-02:** a pass is evidence, not a guarantee.

**RI-05: The sheet changes during an update** (G)
- **Preconditions:** SP. A second identity makes the changes.
- **Steps:** Send an update by label at the same moment as (a) a sort, (b) an insertion above, (c) the deletion of a row above, (d) the deletion of the target, (e) an edit of another cell of the contact. Offsets from −200 to +200 ms, 300 rounds each. Repeat (a) and (b) by row number, as a control.
- **Expected:** The right contact is updated, or nothing is. In (e) both changes are kept. The control hits wrong rows.
- **Evidence:** SE, a full comparison of every row for each round.
- **Pass/fail:** Pass if no wrong row changed in any round **and** the control failed at least once. If the control never failed, the timing was wrong: **inconclusive**. Skip (a) if RI-02 failed.

**RI-06: Row contents replaced** (G)
- **Preconditions:** SP.
- **Steps:** Copy the row and paste it elsewhere. Cut and paste it. Duplicate the row and the whole worksheet. Paste another contact over it. Clear it. Look up the label each time.
- **Expected:** The label stays with the row, not the contact, so pasting over it makes the label wrong. IDs must be distinct, so a copy should not carry the same ID.
- **Evidence:** SE, a table of each action and its result.
- **Pass/fail:** This records behaviour. Fail only if one ID ever matches two rows, because one write would then change both.

**RI-07: A protected worksheet** (G)
- **Preconditions:** SP. Protection that allows only the writer account. A second person with edit access, and the owner.
- **Steps:** As the second person: edit, sort, insert, delete, paste, and use a filter view. Do the same as the owner. Add and enhance as the writer, including creating and deleting labels.
- **Expected:** The second person is refused everything that changes the sheet. The writer is not affected. The owner is **not** blocked.
- **Evidence:** SE, a table of each action and its result.
- **Pass/fail:** Pass if no editor other than the owner and the writer can move or change a contact row. Fail otherwise.

## 6. Failure-injection strategy

We cannot make Google lose a reply on demand. Instead, a **relay** sits between the object and Google.

| Mode | What the relay does | Simulates |
|---|---|---|
| `pass` | Forwards both ways | Normal use, and the relay's own overhead |
| `drop-before-send` | Never forwards | Request lost |
| `drop-after-commit` | Forwards, waits for Google's success, never answers | **Response lost** |
| `hold(n)` | Waits *n* seconds, then forwards, whether or not the object is still waiting | Late landing |
| `status(x)` | Answers *x* without forwarding, or after forwarding | False errors |
| `duplicate` | Forwards the same request twice | A replay on the network |

**Relay design**

- A separate test Worker with its own Durable Object, reachable only through a binding, with no public address.
- It needs its own object because a plain Worker gets at most 30 seconds after its caller leaves [O-C5]. A pending timer keeps an object alive for up to 15 minutes [O-C14].
- It forwards only to the Sheets API and only for the test sheet. It applies its modes to each kind of request separately, so that ticket and contact writes can fail independently. It holds synthetic data and short-lived tokens, in memory only.
- Its log is the independent record of what Google really did.

**Object crashes** use `ctx.abort()` in the test build. Tier L also uses the Vitest plugin's helpers to evict or abort objects and to run alarms.

**Keeping it out of production:** the hooks live in a separate entry file. A check of the production bundle must find none of them, as the Python spike did for its diagnostics.

**What injection cannot show**

- Google's own behaviour when it is truly overloaded or exceeds 180 seconds.
- A real network split between two object instances.
- Real evictions on demand. A soak test of at least 24 hours at low traffic collects what happens naturally.

## 7. Acceptance criteria

| # | Criterion | Scenarios | Kind |
|---|---|---|---|
| AC-V1 | A lost response caused no duplicate and no wrong result in any run | AM-01 to AM-05 | **Mandatory** |
| AC-V2 | A repeated or late write changed nothing in any run | FN-01, FN-02, RI-04, AM-03, EN-05 | **Mandatory**. The fallback cannot meet it |
| AC-V3 | One row per key and per email under concurrency | WC-01, WC-04, ID-02 | **Mandatory** |
| AC-V4 | A crash at any point is recovered | ID-05 to ID-07, DP-04, LR-05 | **Mandatory** |
| AC-V5 | Enhancements never lose or repeat one of our own changes | EN-01 to EN-05, EN-08 | **Mandatory** |
| AC-V6 | Real Google sign-in, read and write work when deployed | GS-01 to GS-03 | **Mandatory** |
| AC-V7 | No write is ever repeated automatically | GS-05, GS-06 | **Mandatory** |
| AC-V8 | No secret or contact data leaks, and the reader's credentials cannot write | SE-01 to SE-04 | **Mandatory** |
| AC-V9 | Real MCP clients work on both protocol generations | DP-02 | **Mandatory** |
| AC-V10 | Nothing stays unsettled for more than 2 minutes once Google is reachable | AM-06, LR-05 | **Mandatory** |
| AC-V11 | 5,000 contacts fit within platform limits | PF-02 | **Mandatory** |
| AC-V12 | One slow write does not block searches, and delays others within budget | LR-02, WC-03 | Target |
| AC-V13 | Speed, quota use and cost are measured, and budgets corrected | PF-01, PF-03, PF-04 | Target |
| AC-V14 | Limits, renewal and rotation work | GS-04, SE-05, SE-06 | Target |
| AC-V15 | **No enhancement changes the wrong contact.** Detection afterwards does not count | RI-01 to RI-07, EN-06, EN-07 | **Mandatory** for in-place enhancement |
| AC-V16 | A replay writes nothing, and reports the original outcome and current state separately | ID-01, ID-04, ID-08, ID-09, EN-03, EN-08 | **Mandatory** |
| AC-V17 | No write follows a cancellation seen before dispatch, and every dispatched write reaches a final state | LR-03, LR-06 | **Mandatory** |
| AC-V18 | Cleanup never removes the protection of an unsettled operation | FN-03, FN-04 | **Mandatory** |

A **target** may be missed with a recorded, owner-approved reason. A **mandatory** criterion may not.

## 8. Required resources

Nothing has been created.

| Where | Resource | Notes |
|---|---|---|
| Cloudflare | Account on Workers Paid | The [handoff](../../../docs/handoff/NEW-CHAT-HANDOFF.md) says the owner has it. Not checked |
| Cloudflare | Test Worker with one SQLite Durable Object class | Name marked as validation |
| Cloudflare | Relay Worker with its own Durable Object class | No public address |
| Cloudflare | Zero Trust turned on, one Access application, one service token | Set-up asks for payment details even on its free plan [O-C18] |
| Cloudflare | Workers Logs | Needed for CPU time |
| Cloudflare | Spending limits for Workers and for Durable Objects | A limit does not guarantee a maximum bill [O-C19], and reaching it stops writes |
| Cloudflare | API token for this one deployment | Narrowest permissions, short life |
| Google Cloud | Separate test project with the Sheets API enabled | Keeps quota and access apart |
| Google Cloud | Reader and writer service accounts, one key each | An organisation policy can block key creation [O-G7] |
| Google Cloud | A third identity for the checking script | So that checks do not use the tested quota. It also makes the competing changes in RI-05 |
| Google | A second person's account with edit access | For RI-07. Can be a test account |
| Google Drive | One synthetic test sheet, and one unshared sheet | Shared only with the accounts above |
| Local | Node 22.19 or later | Needed by Wrangler 4.176.1 |

No custom domain, Tunnel, container or database is needed.

## 9. Costs, limits and capacity

### Documented limits

| Limit | Value | Source |
|---|---|---|
| Sheets reads, and writes | 60 a minute each per user per project; 300 a minute each per project | O-G1 |
| Batch request | Counts as one request | O-G1 |
| Sheets processing time for one request | 180 s, then a timeout error | O-G1 |
| Recommended request size | 2 MB | O-G1 |
| Developer metadata | 30,000 characters per worksheet, plus 30,000 for the spreadsheet | O-G2 |
| Google access token | About 1 hour | O-G3 |
| Worker and object memory | 128 MB per isolate | O-C5 |
| CPU | 30 s per request by default on Paid, up to 5 minutes; 10 ms on Free | O-C5 |
| Request duration | No fixed limit while the client is connected | O-C5 |
| Connections waiting for a reply | 6 per request | O-C5 |
| One object | About 1,000 requests a second, soft limit | O-C7 |
| Alarm | 1 per object, 15 minutes, 6 retries | O-C5, O-C15 |
| Object requests during a Cloudflare runtime update | Up to 30 s to finish | O-C14 |

**Not documented in the pages we read:** what sorting does to row labels, how two simultaneous requests for one ID are resolved, what a write by a missing label returns, how soon a write is visible to a read, the longest delay before a late request lands, and whether a request that Google times out may still be saved.

### Quota per operation [I]

| Operation | Reads | Writes |
|---|---:|---:|
| Search | 1 | 0 |
| Add | 1 | 1 |
| Duplicate result | 1 | 0 |
| Enhance | 2 (find the row, then check through the ticket) | 3 (create ticket, update, delete ticket). Deletions can be grouped |
| Settling one lost add | 1 to 3 | 0 or 1 |
| Settling one lost enhancement | 2 | 1 |

At 3 writes each, Google's quota allows at most about 20 enhancements a minute.

- **With one account**, 60 calls a minute already use all 60 reads. Retries and settling would exceed it.
- **With two accounts**, searches cannot use up the writer's quota.
- **Rate limiting:** Cloudflare's limiter in the Worker for abuse, plus an exact Google budget in the object for writes.
- **Caching:** cache access tokens, and the header check for a few minutes [A]. **Do not** cache contacts at first: it would hide a contact that was just added.

### Expected volume and speed

| Item | Value | Status |
|---|---|---|
| Typical use | 1,000 calls a day, 20% writes | Assumption from the earlier comparison |
| Peak | 60 calls a minute, bursts of 10 | Approved limits |
| Time for one add | About 1 to 3 s | **Guess.** PF-01 replaces it |
| Resulting write rate | About 20 to 60 a minute | Follows from the guess |

### Estimated costs

> **These are estimates, not quotes.** Prices were read on 2026-12-21. Volumes are assumptions and CPU figures are guesses until PF-01.

| Item | Validation period | Production, per month |
|---|---:|---:|
| Workers Paid minimum | $5, already paid if the handoff is right | $5 |
| Usage above the allowance | $0 expected | $0 at typical use; about $1 at a constant 60 calls a minute |
| Sheets API | $0 | $0. Google does not charge for it [O-G1] |
| Cloudflare Access | $0 expected on the free plan. Check at set-up | Not used |
| Logs | $0 expected | $0 expected |

- **Allowance check for validation:** even 100,000 Worker requests, 100,000 object requests and two objects active for 40 hours (about 37,000 GB-s) stay well inside the
  monthly allowances of 10 million, 1 million and 400,000 GB-s [O-C20].
- **One object cannot exceed its time allowance alone.** Running nonstop for 31 days uses about 343,000 GB-s. The allowance covers the whole account.
- **The $1 is all CPU:** 7.8 million requests at a guessed 10 ms each, minus the included 30 million ms. It comes from the earlier comparison. Fences and alarms add storage writes, but these stay far below 50 million a month.
- **Logs:** Paid includes 50 GB of ingestion and 10 GB-months of storage per billing cycle [O-C21].

## 10. Risks and unresolved questions

### Risks

| Risk | Likelihood | Impact | Response |
|---|---|---|---|
| The fence does not hold under a race | Unknown | **High** | FN-01 and FN-02 come first. Alternatives in section 4 |
| A rare race exists that the tests did not catch | Unknown | **High** | Cannot be excluded. Keep the contact ID check, look for duplicates regularly, and make no exactly-once claim |
| Google later changes or limits chosen metadata IDs | Low | High | Run FN-01 and RI-04 as regular checks. If one fails, stop writes and choose an alternative from section 4. Do not switch silently to the weaker fallback |
| A sort or paste makes an enhancement hit the wrong contact | Low with a ticket, not zero | **High** | Ticket **and** protected worksheet, or append-only. RI and EN-06 decide |
| The owner edits a protected sheet while the server runs | Medium | **High** | Written procedure: pause enhancements first. It cannot be enforced |
| A compromised Worker uses the writer's key | Low | High | Accepted for validation. A separate writer script if isolation is needed |
| Google's library misbehaves on Workers | Medium | Medium | Web Crypto sign-in and plain `fetch` |
| A library update re-enables write retries | Medium | High | GS-06 as a permanent automated test |
| Labels fill the 30,000-character allowance | Low | Medium: writes stop | Cleanup, and an alert at 80% |
| One object means one place to fail | Certain | Low | Accepted. Writes pause briefly; searches continue |
| The harness grows into the CRM | Medium | Medium | Keep it separate, and delete it afterwards |

### Unresolved technical questions

1. Does Google resolve a **race** for one ID correctly? (FN-02) Tests can only disprove it.
2. How exactly does Google report "ID in use"? (FN-01)
3. **Does a row label follow its contact when the sheet is sorted?** (RI-02)
4. What does a write by a missing label do, and can undo bring a label back? (RI-03, RI-04)
5. Does Google find the row and write to it in one step? (RI-05) Tests can only disprove it.
6. Is a write visible to the next read at once, across accounts? (GS-07)
7. How late can a lost request land? This sets the `T` lifetime. No test can give an upper limit.
8. Can cleanup share a batch with a write without putting the write at risk? (FN-03)
9. Can the official library share sign-ins safely between requests in a Worker? (GS-04)
10. Does work in the object really survive a disconnect through Cloudflare's network, and how fast does the signal arrive? (LR-03)
11. Can a real overlap of two instances be provoked? (WC-04)

### Decisions already made

Made by the owner when reviewing the first draft. **They cover validation only, not production.**

| # | Decision | Condition |
|---|---|---|
| A1 | The fence with chosen metadata IDs may be tested | Experimental candidate. No production guarantee |
| A2 | Two service accounts | Security limits documented in section 3 |
| A3 | `BUSY`, `NOT_APPLIED`, `OUTCOME_UNKNOWN` | In principle. Definitions still to be confirmed (D5) |
| A4 | Time budgets, queue length, label lifetimes, recovery limit | Provisional values, to be corrected by measurement |
| A5 | Private Cloudflare test deployment | In principle. **Needs separate approval before step 3** |
| A6 | A separate TypeScript harness, such as `spikes/typescript-workers-validation/`, and its own GitHub issue | Neither exists yet |
| A7 | A dispatched write may finish after a disconnect | Queued work should be cancellable |
| A8 | The journal keeps as little personal data as possible | Replay rules to be confirmed (D3, D4) |

### Decisions still needed

| # | Question | Recommendation | Needed before |
|---|---|---|---|
| D1 | How should enhancements avoid the wrong contact? | Ticket **and** protected worksheet if the RI tests pass. Otherwise append-only | End of step 1 |
| D2 | Should `enhance_contact` get its own `idempotency_key`? This changes FR-08 | Yes. Use it in the harness now, and change the requirement after a "go" | Step 2 |
| D3 | On a replay: return original outcome and current state separately, and never add a deleted contact again? | Yes | Step 2 |
| D4 | Retention: full entries for 90 days, then key records without contact values for the life of the deployment? | Yes | Step 2 |
| D5 | Are the definitions of the three new results right? | As in section 4 | Step 2 |
| D6 | Is it acceptable that a manual edit to the **same cell**, during the short write window, is overwritten? | Yes, as in ADR-003. A protected worksheet makes it rare | End of step 1 |
| D7 | If the fence fails, which alternative? | Evaluate option A. Do not accept the weaker fallback by default | Only if FN-01 or FN-02 fails |
| D8 | Should enhancing an email check for duplicates? The requirements do not say | Yes, and refuse with the duplicate result | CRM implementation |
| D9 | Create or authorise the Google test project, accounts and sheets | Needed for any test | **Step 1** |

### Conflicts with approved documents

These are reported, not changed. All need resolving before CRM implementation, not before validation.

| Document | Conflict |
|---|---|
| [Architecture](../../../docs/architecture/architecture.md), ADR-001, NFR-08, AC-08 | Docker, reverse proxy and Tunnel |
| FR-08, AC-05, ADR-003 | One application instance with an in-process lock. If chosen: a key for `enhance_contact`, or append-only enhancements |
| FR-04, Architecture 5.2 | A retry returns "the existing contact". They do not say what happens if it was deleted, enhanced or expired |
| [Operational limits](../../../docs/requirements/operational-limits.md), sections 3 and 6 | No queue or database, and an exact per-process rate limit |
| Architecture, section 10; ADR-002 | Error list; one service account |
| [README](../../../README.md) and handoff | Still name Python as the direction |
| Issues #1, #4, #6, #7 and #11 | Docker, `RAW` mode and in-process locks. The fence uses `batchUpdate` with string values, which should have the same effect as `RAW` (GS-03) |

## 11. Proposed implementation sequence

Each step ends with a short report and **waits for approval**.

| Step | Work | Needs | Exit condition |
|---|---|---|---|
| **0** | Confirm this revision. Open an issue. Authorise the Google resources | Owner | Written confirmation |
| **1** | **Google experiments:** FN-01 to FN-03, RI-01 to RI-07, GS-02, GS-03, GS-07 | Google project and sheets. **No Cloudflare** | Separate decisions for adds (fence, or an alternative) and enhancements (ticket with protection, append-only, or an alternative) |
| **2** | Local harness: queue, journal, recovery and fake sheet. All tier L tests | Nothing external | Every tier L scenario passes, controls fail as expected |
| **3** | Private deployment: DP and SE groups, GS-01, GS-04, GS-05 | Cloudflare resources, separate approval to deploy | Closed by default; Google works |
| **4** | Relay and critical tests: AM, ID, EN, WC, LR | Step 3 | AC-V1 to AC-V5 and AC-V15 to AC-V18 decided |
| **5** | Performance, quotas and a 24-hour soak | Step 4 | Budgets corrected, costs measured |
| **6** | Findings report, go/no-go decision, then clean-up | All | Owner decision |
| 7 | If "go": new ADRs and requirement changes, then the CRM issues | Outside this plan | |

- **Step 1 comes first** because it is cheap and its result could change the design. If it rules out in-place enhancement, revise this plan before step 2.
- **RI-02 is the quickest decisive test.** Run it and FN-01 on the first day.
- **RI-05 sets the pace of step 1.** Its 1,500 rounds use about 2 to 3 writes each, so they take about an hour or more at 60 writes a minute, plus the control runs.
- **Google's quota sets the pace of step 4.** One AM-01 run uses about 3 reads, so 300 runs take at least 15 minutes at 60 reads a minute. AM-03 is slower because of its long holds.
- **Suggested tests:** Vitest with `@cloudflare/vitest-plugin`, which Cloudflare now recommends [O-C22].

### Step 1 readiness

| Needed | Status |
|---|---|
| Test definitions, with pass and fail rules | Ready |
| Permission to test the fence and use two accounts | Given (A1, A2) |
| Confirmation of this revision | **Open** |
| GitHub issue | Approved, **not opened** |
| Google test project, sheets and accounts (D9) | **Not created or authorised** |
| Test script in the harness folder | **Not written.** This documentation task excludes it |

**Step 1 can begin once the four open items are done.** No Cloudflare decision is needed for it. D1 to D8 do not block it.

## 12. Go/no-go criteria

### Go

**All** of these must be true:

1. Every mandatory criterion in section 7 passed, on tier D where one is listed.
2. AM-01: 300 of 300 runs with one row and a correct result. AM-03: 100 of 100.
3. FN-02 and RI-04 had no violation, with both sides winning often enough to count.
4. No invariant violation is left unexplained, including during the soak.
5. **No enhancement changed the wrong contact in any run,** under conditions that will also hold in production: a protected worksheet, or append-only enhancements.
6. The owner has decided D1 to D7 where they apply, and accepted the remaining limits in writing.

### Conditional go

| If | Then |
|---|---|
| The fence fails | **No-go for this design by default.** Evaluate the alternatives in section 4. The owner may still accept the weaker fallback for **adds only**, through a written exception to AC-V1 and AC-V2 that names the risk of duplicates |
| Sorting moves labels to the wrong contact, but protection works | Go for in-place enhancement **only** with a protected worksheet and a written procedure for the owner's own edits |
| Tickets fail, or protection is not acceptable | Go for adds and search. Enhancements wait for the append-only design and its own validation |
| The official Google library fails, but Web Crypto and `fetch` pass | Go, with the smaller client |
| 5,000 rows fail only with full notes | Go, if searches stop reading notes and PF-02 passes |
| A target is missed | Go, with a recorded reason and corrected limits |

### No-go

**Any one** of these stops the work:

- A duplicate, a false success or a silently lost update that has no fix shown by a full re-run.
- **An enhancement that changes the wrong contact under the conditions chosen for production,** even if it is detected.
- Cleanup that removes the protection of an unsettled operation, with no fix.
- An object writes after a newer instance has taken over, and the fence does not stop it.
- A secret or contact data reaches logs, and this cannot be prevented.
- Real MCP clients cannot use the endpoint reliably.
- The fence fails, and the owner accepts neither an alternative nor a written exception.

**After a no-go:** the likely next option is to keep contacts in the object's own database and copy them to Google Sheets. That removes the ambiguity from the source of truth, but
changes ADR-003 and the purpose of the project. It needs its own evaluation.

### What a "go" does not mean

It would show that the design held under the injected failures, on one account, over a limited time. It would **not** prove exactly-once writes, protect
against every manual edit, or approve production.

## Sources

All read on 2026-12-21.

| Ref | Source |
|---|---|
| O-C1 | [Workers RPC lifecycle](https://developers.cloudflare.com/workers/runtime-apis/rpc/lifecycle/) |
| O-C2 | [Cloudflare MCP handler](https://developers.cloudflare.com/agents/api-reference/mcp-handler-api/) |
| O-C3 | [Rules of Durable Objects](https://developers.cloudflare.com/durable-objects/best-practices/rules-of-durable-objects/) |
| O-C4 | [SQLite storage](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/) |
| O-C5 | [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) |
| O-C6 | [Durable Object known issues: global uniqueness](https://developers.cloudflare.com/durable-objects/platform/known-issues/) |
| O-C7 | [Durable Object limits](https://developers.cloudflare.com/durable-objects/platform/limits/) |
| O-C8 | [Data location](https://developers.cloudflare.com/durable-objects/reference/data-location/) |
| O-C9 | [Compatibility flags](https://developers.cloudflare.com/workers/configuration/compatibility-flags/) |
| O-C10 | [Durable Object code updates](https://developers.cloudflare.com/durable-objects/deployments/durable-objects-code-updates/) |
| O-C11 | [workers.dev](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/), [Access for Workers](https://developers.cloudflare.com/workers/configuration/cloudflare-access/) |
| O-C12 | [Access service tokens](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/) |
| O-C13 | [Secrets](https://developers.cloudflare.com/workers/configuration/secrets/) |
| O-C14 | [Durable Object lifecycle](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/) |
| O-C15 | [Alarms](https://developers.cloudflare.com/durable-objects/api/alarms/) |
| O-C16 | [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/) |
| O-C17 | [Rate limiting binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) |
| O-C18 | [Zero Trust set-up](https://developers.cloudflare.com/cloudflare-one/setup/) |
| O-C19 | [Durable Object spending limits](https://developers.cloudflare.com/durable-objects/platform/spend-management/) |
| O-C20 | Pricing: [Workers](https://developers.cloudflare.com/workers/platform/pricing/), [Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/) |
| O-C21 | [Observability pricing](https://developers.cloudflare.com/observability/pricing/) |
| O-C22 | [Vitest integration](https://developers.cloudflare.com/workers/testing/vitest-integration/), [test APIs](https://developers.cloudflare.com/workers/testing/vitest-integration/test-apis/) |
| O-C23 | [Wrangler configuration: Durable Object bindings and `script_name`](https://developers.cloudflare.com/workers/wrangler/configuration/) |
| O-G1 | [Sheets API usage limits](https://developers.google.com/workspace/sheets/api/limits) |
| O-G2 | [Sheets metadata guide](https://developers.google.com/workspace/sheets/api/guides/metadata) |
| O-G3 | [OAuth for service accounts](https://developers.google.com/identity/protocols/oauth2/service-account) |
| O-G4 | [Sheets batchUpdate requests](https://developers.google.com/workspace/sheets/api/reference/rest/v4/spreadsheets/request) |
| O-G5 | [Sheets API discovery document](https://sheets.googleapis.com/$discovery/rest?version=v4), revision 20261215 |
| O-G6 | [DeveloperMetadata reference](https://developers.google.com/workspace/sheets/api/reference/rest/v4/spreadsheets.developerMetadata) |
| O-G7 | [Service account keys](https://docs.cloud.google.com/iam/docs/keys-create-delete) |
| O-G8 | [values.batchUpdateByDataFilter](https://developers.google.com/workspace/sheets/api/reference/rest/v4/spreadsheets.values/batchUpdateByDataFilter) |
| O-G9 | [Protect, hide and edit sheets](https://support.google.com/docs/answer/1218656) |
| O-M1 | [MCP Streamable HTTP, 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http) |

**Package source read [S], not run:** `gaxios` 8.4.0 (`retry.js`: `PUT` is retried, timeouts included), `googleapis-common` 9.4.2 (retries on by default), `google-auth-library` 11.4.1
(shared pending sign-in) and `@modelcontextprotocol/server` 2.6.0 (60 s request timeout, 4 MiB body limit).

**Project evidence:** [technical findings](technical-findings.md), [Phase E evaluation](phase-e-architecture-evaluation.md),
[architecture comparison](cloudflare-workers-architecture-comparison.md).
