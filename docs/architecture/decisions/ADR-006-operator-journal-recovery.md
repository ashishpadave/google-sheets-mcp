# ADR-006: Resolve journal entries with a local, signed operator tool

- **Status:** Accepted ([owner decision](https://github.com/ashishpadave/google-sheets-mcp/pull/63#issuecomment-8023844936)). Partially implemented: the access path, signed `list` and `inspect` commands were verified on the isolated test Worker under [PR #65](https://github.com/ashishpadave/google-sheets-mcp/pull/65). `resolve` and `export` are deferred; they are not MVP completion gates. The operator list is empty again, and this capability is not deployed to the demonstration Worker.
- **Date:** 2026-12-24
- **Extends:** [ADR-004](ADR-004-durable-object-write-coordinator.md) (operator recovery and resolution record)
- **Related:** [Journal recovery design](../journal-recovery-design.md) (command contract, workflow, threats, tests), issue [#62](https://github.com/ashishpadave/google-sheets-mcp/issues/62)

## Context

One `UNRESOLVED` journal entry blocks every write until an operator resolves it, and no means to do so exists. ADR-004 fixes the recovery procedure and the resolution record, and rules out an MCP tool or the public endpoint. It leaves the mechanism open.

Three facts shape the choice:

- Only the deployed Worker's own code can reach the journal. It is key-value data inside the Durable Object.
- A local process cannot bind to a deployed Durable Object. Cloudflare's [documented workaround](https://developers.cloudflare.com/workers/local-development/) is a remote service binding to the deployed Worker.
- A service binding does not say which person is calling. Cloudflare account access alone therefore cannot fill in `operator_id`.

## Decision

### 1. Access: a local tool over a service binding

A local command-line tool, run from this repository, calls a named entrypoint (`JournalAdmin`) exported by the existing Worker script. It connects with Wrangler's `getPlatformProxy` and a **remote service binding**, declared in a separate configuration file that is never deployed.

- `JournalAdmin` has RPC methods only and no `fetch` handler. It passes each request to new administrative methods on `WriteCoordinator`.
- The public Worker gains no route and no MCP tool. Its default export, which handles all public HTTP, never refers to `JournalAdmin` or the administrative methods.
- The MCP bearer token is neither needed nor accepted.
- The class, binding, namespace, object name and migration stay as they are.

Getting this far requires a Cloudflare credential that can write Workers in this account.

### 2. Identity: an enrolled key signs every request

Each operator has their own Ed25519 key pair. The passphrase-encrypted private key stays on their machine. The public key and operator ID are enrolled in a tracked Worker variable, `JOURNAL_OPERATORS`, so enrolment and revocation go through a reviewed pull request and a deployment.

The tool signs every request, including reads. **The Durable Object verifies the signature itself**, so neither the entrypoint, the public Worker nor another Worker bound to the class can act without an operator's key. `operator_id` comes from the key that verified. A request that supplies one is refused.

Each signature covers the command and its content, the target object's ID and the time of signing. It cannot be reused for another entry or environment, and it expires after five minutes. With no operator enrolled, administration is off and MCP behaviour is unchanged.

### 3. Resolution: one entry, checked against what the operator saw

`resolve` acts on one `UNRESOLVED` entry, inside the coordinator's existing write queue. It re-reads the journal and the sheet, and refuses if either differs from the inspection the operator signed. The new status and the audit record are committed in one atomic storage write, followed by `sync()`.

There is no bulk resolution, force option, status edit or delete.

### 4. Decisions: four fixed values

| `decision` | Final status | Use when |
|---|---|---|
| `APPLIED` | `SUCCEEDED` | Evidence shows the write was applied |
| `NOT_APPLIED` | `FAILED` | Evidence other than absence or elapsed time shows it was not applied |
| `REVERTED` | `FAILED` | It was applied, fully or partly, and the operator corrected the sheet |
| `UNDETERMINABLE` | `FAILED` | The outcome is unknown. Also requires explicit acceptance of the residual risk |

### 5. Audit: kept indefinitely

The resolution record stays in the journal entry in ADR-004's form. The signed request and its signature are stored beside it, under a separate key, so an export can be checked later against the operator's public key.

Both are kept for as long as the Durable Object exists. The operator exports them after each resolution. No command deletes them, and any future deletion needs its own approved issue.

## What this changes in ADR-004

The owner approved these extensions:

| ADR-004 as accepted | With this ADR |
|---|---|
| No administrative API is implemented | The deployed script gains an administrative RPC interface. It is not HTTP or MCP, and every call needs an operator signature |
| `decision` is free text, described by example | One of the four values above. No resolution record exists yet, so no stored data is affected |
| The resolution record is kept with the entry | Unchanged, plus a signed-request record under its own key |
| Does not say whether resolving needs a readable sheet | `resolve` is refused while the sheet cannot be read |
| Retention of resolution records is undecided | Indefinite, with operator exports |

Everything else stands, including the write block, the permitted transitions, automatic pruning and the identity commitments. This ADR does not allow an operator to resolve a `PENDING` entry.

## Alternatives considered

**Access**

| Alternative | Reason not chosen |
|---|---|
| Administrative route on the public Worker | Prohibited by ADR-004 and the issue |
| Separate administrative Worker behind Cloudflare Access | Gives real user identity, but adds a permanent internet-facing hostname, a second Worker and Access policies for a rare task |
| Deployed Worker without a route, bound to the Durable Object | Still needs a way to be called, so it adds a component and solves nothing |
| Cloudflare Data Studio | [Works on data stored through the SQL API](https://developers.cloudflare.com/durable-objects/observability/data-studio/); the journal uses the key-value API. It would also skip validation and the audit record |
| Temporary Worker version that resolves the entry | Changes production code during an incident, with no fixed contract |

**Identity**

| Alternative | Reason not chosen |
|---|---|
| Google sign-in (OIDC token checked by the Worker) | The strongest alternative: a real account with multi-factor sign-in. It needs an OAuth client and a call to fetch Google's signing keys. Prefer it if there will be several operators |
| Cloudflare account identity looked up by the tool | The Worker would have to trust what the tool reports |
| Cloudflare API token sent to the Worker for checking | Hands a powerful credential to application code |
| Binding properties (`ctx.props`) | Identify a configuration, not a person |
| Shared administrative secret | Cannot tell operators apart |

## Consequences

- Recovery works with the public endpoint disabled.
- Operators must be trusted deployers. The Cloudflare access this path needs is also enough to deploy code, so **the signature gives attribution and stops accidental or indirect access. It does not stop a malicious account administrator.**
- While the tool runs, Wrangler uploads a temporary proxy to Cloudflare's preview service, protected by a short-lived token. This is a transient surface outside the public Worker. A caller who got through it would still need an operator's signature.
- The mechanism depends on Wrangler's remote bindings. RPC to a named entrypoint was confirmed by reading the pinned Wrangler 4.176.2 source and configuration schema. **It has not been run against Cloudflare.** The first implementation issue must prove it on the test Worker before anything else is built. If it fails, work stops and this ADR returns for review.
- Acceptance does not authorise any deployment, or any change to the test Worker. Each one needs the owner's explicit approval.
- A lost key does not lock out recovery: a new one is enrolled by pull request and deployment.
- An operator can still make a wrong decision. ADR-004's residual risk of a late write remains.
