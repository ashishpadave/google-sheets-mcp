# Journal recovery design

**Status: accepted design; partial implementation, remaining work deferred.** Issue [#62](https://github.com/ashishpadave/google-sheets-mcp/issues/62) accepted the design. Signed `list` and `inspect` are implemented and were verified on the isolated test Worker only ([how to use them](../deployment/journal-administration.md)). `resolve` and `export` are intentionally deferred and are not required to close the portfolio MVP. No deployment or journal mutation is authorised by this status update.

[ADR-006](decisions/ADR-006-operator-journal-recovery.md) records the decisions and alternatives. This document gives the detail needed to implement and operate them. [ADR-004](decisions/ADR-004-durable-object-write-coordinator.md) remains authoritative for journal statuses and the recovery procedure.

## 1. Request path

```mermaid
flowchart LR
    OP[Operator] --> CLI[Local tool<br/>signs each request]
    CLI -->|Wrangler remote service binding<br/>Cloudflare credential| EP[JournalAdmin entrypoint<br/>RPC only]
    EP --> DO[WriteCoordinator<br/>verifies signature]
    DO --> J[(Journal and audit records)]
    DO -->|read only| GS[Google Sheet]
    NET[Public internet] -->|HTTP| PUB[Default export<br/>/mcp, /health]
    PUB -->|addContact, enhanceContact only| DO
```

Two independent credentials are needed:

| Credential | Proves | Held |
|---|---|---|
| Cloudflare login or API token that can write Workers | Access to the account | Wrangler's own store, or the shell environment for one session |
| Operator private key (Ed25519) | Which operator is acting | Encrypted file outside the repository. The passphrase is prompted for, never passed as an argument |

The tool never needs the MCP bearer token or the Google service-account key.

## 2. Signed requests

The tool sends `{ key_id, statement, signature }`. `statement` is the exact JSON text that was signed, prefixed for signing with `google-sheets-crm-journal-admin/v1` and a line feed. The Durable Object verifies the received text before parsing it, so no canonical JSON form is needed.

| Statement field | Rule |
|---|---|
| `command` | `list`, `inspect`, `resolve` or `export`; must match the method called |
| `target` | The Durable Object's own ID. Prevents use of a test signature in production |
| `request_id` | New lowercase UUID |
| `issued_at` | Within five minutes of the object's clock, either way |
| `params` | The command's inputs (section 3) |

Checks run in this order: size limit (16 KiB), known `key_id`, signature, strict schema, `command`, `target`, `issued_at`, then the command itself. Unknown fields are refused, including `operator_id`.

A captured read can be replayed for up to five minutes, by someone who can already reach the entrypoint. It returns journal metadata only. The implementation narrows this: the object also refuses a request it has already accepted, until it restarts. A replayed `resolve` changes nothing (section 5).

**Enrolment.** `JOURNAL_OPERATORS` is a JSON list of `{ operator_id, public_key }`. Use a pseudonymous ID, not an email address, because the file is tracked. `key_id` is the SHA-256 of the public key. IDs and keys must be unique, and one person uses one ID. If the value is absent, empty or invalid, administration is refused and MCP requests are unaffected.

**Target.** The tool keeps the expected object ID for each environment in a local file. An unsigned `target` call returns the deployed object's ID, which reveals nothing about the spreadsheet. The tool stops if the two differ.

## 3. Commands

All commands print JSON with `--json`. None accepts a spreadsheet, a worksheet or a contact value.

| Command | Input | Output | Changes the journal |
|---|---|---|---|
| `journal list` | None | `writes_blocked`, all `PENDING` and `UNRESOLVED` entries (ID, type, status, times), and the count of unreadable entries with their keys | No |
| `journal inspect <operation_id>` | Operation ID | The full entry, `entry_digest` and a live `sheet_check` | No |
| `journal resolve <operation_id>` | See below | The final entry and its resolution record | Yes |
| `journal export --out <file>` | A new file outside the repository | Every resolved entry with its signed request, one JSON object per line, and a SHA-256 of the file | No |

`writes_blocked` is true if any entry is `PENDING`, `UNRESOLVED` or unreadable.

### What `inspect` returns

- **Journal entry:** the fields ADR-004 lists. These are IDs, hashes, times, the attempt count and earlier observations. The journal holds no contact values.
- **`entry_digest`:** SHA-256 of the stored entry, used to detect changes.
- **`sheet_check`:** what a fresh read shows, without contact values:

| Field | Meaning |
|---|---|
| `state` | `MATCHES_EXPECTED`, `DIFFERS`, `ABSENT` or `UNREADABLE` |
| `observed_record_version`, `payload_hash_matches` | Fingerprint evidence, when the contact was found |
| `same_email_count` | Other rows with the found contact's email. `null` if the contact is absent, because the journal does not store the email |
| `error` | For `UNREADABLE`: the safe reason, row number and field names already produced by the repository |

The operator looks at contact values in Google Sheets, under their own Google account, by searching for `contact_id`. The tool never shows them.

### What `resolve` requires

| Input | Rule |
|---|---|
| `entry_digest`, `sheet_check` | From the inspection being acted on |
| `new_status`, `decision` | An allowed pair from [ADR-006](decisions/ADR-006-operator-journal-recovery.md#4-decisions-four-fixed-values) |
| `reason` | 1 to 2,000 characters: what was checked, any correction made, and references to evidence. Never contact values |
| `responsibility_accepted` | Exactly `true` |
| `residual_risk_accepted` | Exactly `true` for `UNDETERMINABLE`; must be absent otherwise |

The tool has no default for the status, the decision or either acceptance. It shows a summary, then asks the operator to type the operation ID and the final status. It signs only after that. There is no `--yes` option.

The server cannot detect contact values in free text. The tool warns about text that looks like an email address or phone number, and the operator is responsible for the content.

### Errors

| Code | Meaning | Operator action |
|---|---|---|
| `ADMIN_DISABLED` | No valid operator list is deployed | Enrol an operator |
| `UNAUTHORIZED` | Unknown key, bad signature, wrong target or expired request. The reply does not say which | Check the key, target and clock |
| `INVALID_REQUEST` | A field is missing, unknown or invalid. Names fields, never values | Correct the input |
| `ENTRY_NOT_FOUND` | No such entry | Run `list` |
| `NOT_UNRESOLVED` | The entry is `PENDING`, or was finalized automatically | See section 4, step 1 |
| `ALREADY_RESOLVED` | An operator already resolved it. Returns that record | Stop and review it |
| `STALE_ENTRY` | The entry changed after inspection | Inspect again |
| `SHEET_CHANGED` | The sheet check differs from the inspected one | Inspect again |
| `SHEET_UNAVAILABLE` | The sheet cannot be read or is invalid | Repair the sheet or wait, then inspect again |
| `JOURNAL_UNREADABLE` | A stored entry fails validation | Stop. This needs a migration plan (ADR-004) |
| `INTERNAL_ERROR` | Unexpected failure; the outcome may be unknown | Run `inspect` before anything else |

A lost connection is reported as an unknown outcome, never as a failure.

## 4. Operator workflow

This is the content the runbook must have. The implementation issue adds exact commands.

**Before starting**

- Use an up-to-date checkout of `main`, the pinned Wrangler, an enrolled key and Editor access to the sheet.
- Confirm the target environment.
- Ask people to stop editing the worksheet until the end.
- **Do not** delete the Worker, change the spreadsheet or worksheet variables, roll back, or use Durable Object point-in-time recovery to clear a block. Each can hide or destroy the journal.

**Steps**

1. **List.** Run `journal list`. A `PENDING` entry cannot be resolved by an operator: the coordinator reconciles it before the next write. If it stays `PENDING`, the sheet read is failing, so fix that first.
2. **Allow time for a late write.** Google [documents](https://developers.google.com/workspace/sheets/api/limits) a 180-second limit for processing one request (checked 2026-12-24). Wait at least that long after the entry's `updated_at`. This lowers the risk; it is not evidence that the write failed.
3. **Inspect.** Run `journal inspect` and look at the row in Google Sheets. For an add, also search for other rows with the same email. The version history in Google Sheets may show whether and when the change was made.
4. **Decide** using the table below.
5. **Correct the sheet if needed,** then inspect again. The earlier inspection is no longer valid.
6. **Resolve.** Record the evidence and any correction in `reason`.
7. **Verify.** Run `journal inspect` to confirm the final status and record. Run `journal list` and repeat from step 1 if writes are still blocked.
8. **Export.** Run `journal export` and store the file as section 6 describes.
9. **Tell the client user** the outcome. After `FAILED`, an enhancement needs a new preview. An add should be retried with the **same** idempotency key: if the original write lands late, the repeated `contact_id` is then detected instead of becoming a silent duplicate.

| What the evidence shows | Decision |
|---|---|
| `MATCHES_EXPECTED` | `APPLIED` |
| `DIFFERS`, and version history shows the write was applied and later edited | `APPLIED` |
| `DIFFERS` or a duplicate, and the operator removes the operation's effect | `REVERTED` |
| Positive evidence that the write never happened | `NOT_APPLIED`. Rare: a missing row or unchanged values are not enough |
| `ABSENT`, or old values remain, with nothing more to go on | `UNDETERMINABLE` |

The server does not reject a decision that disagrees with `sheet_check`, because later edits can explain the difference. The tool warns, and `reason` must explain it. The check made at resolution is stored with the entry.

## 5. Concurrency and interruption

`resolve` runs these steps as one task in the coordinator's existing queue, so no write or other resolution can run between them:

1. Read the whole journal. Stop if any entry is unreadable.
2. If the entry is already resolved, return the stored result when the signed statement is identical, or `ALREADY_RESOLVED` otherwise.
3. Require status `UNRESOLVED` and a matching `entry_digest`.
4. Read the sheet once and require the same `state`, record version and hash result as inspected.
5. Build the record. The object sets `operator_id`, `resolved_at` and `previous_status`. Validate it with the existing journal schema and transition rules.
6. Store the entry and the signed request with one multi-key `put`, which Cloudflare documents as atomic, then `sync()`.
7. Report success only after `sync()` returns.

| Situation | Result |
|---|---|
| Two operators resolve the same entry | The first commits. The second gets `ALREADY_RESOLVED` |
| The entry or the sheet changes after inspection | `STALE_ENTRY` or `SHEET_CHANGED`. Nothing is stored |
| The sheet changes after step 4 | Not detectable: Google Sheets has no locking. A remaining risk |
| Several entries are unresolved | Resolve each separately, with its own evidence. Writes stay blocked until none is left |
| Interrupted before step 6 commits | The entry is still `UNRESOLVED`. Start again from inspection |
| Interrupted after the commit, before the reply | The entry is resolved. `inspect` shows it, with the `request_id` |
| The same signed request is sent again | Within five minutes: the stored result, nothing written. Later: `UNAUTHORIZED` |

The tool never retries `resolve` by itself. It prints the `request_id` before sending, so the operator can match it afterwards.

`resolve` never sends the original write again and never changes the sheet.

## 6. Audit record and retention

| ADR-004 requirement | Stored as | Set by |
|---|---|---|
| Operator identity | `operator_id` | Object, from the verified key |
| Resolution timestamp | `resolved_at` | Object |
| Previous status | `previous_status` | Object |
| New status | `new_status` | Operator |
| Resolution decision | `decision` | Operator |
| Reason or evidence | `reason`, plus the final sheet observation | Operator; object |
| Acceptance of responsibility | `responsibility_accepted` | Operator |
| *Added:* residual-risk acceptance, `request_id`, inspected state, `key_id`, signature | Signed request, key `resolution-proof/<operation_id>` | Operator, verified by the object |

The entry keeps its current stored shape, so an older Worker version can still read it. The signed request has its own key prefix, which the journal store does not read or prune.

- **Protection.** Automatic pruning already skips every entry with a resolution, and it deletes only `journal/` keys. No command edits or deletes a record.
- **Retention.** Indefinite. Resolutions should be rare, so growth is negligible.
- **Backup.** Export after each resolution, and before any reconfiguration or migration. Keep the file in access-controlled storage outside the repository. It holds identifiers and free text, so do not attach it to an issue or PR.
- **Checking an export.** The tool can verify each signature offline with the enrolled public key. Keep the public keys of revoked operators. The signature covers what the operator submitted, not the fields set by the object.
- **Deleting records later** needs an approved issue that defines the verified export and its own audit entry.

## 7. Threats and limits

| Threat | Control | What remains |
|---|---|---|
| MCP client or leaked bearer token attempts a resolution | No route or tool; the token is not accepted | None known |
| Public Worker bug reaches an administrative method | The object requires an operator signature | A bug in the verification itself |
| Another Worker in the account binds to the class or entrypoint | Same | It could still call the normal write methods, as today |
| Another local process uses the tool's local proxy port | Same | It can call `target` |
| Spoofed identity | ID derived from the verified key | A stolen key **and** passphrase, together with Cloudflare access |
| Request copied to another entry, environment or time | Signature covers all three | Reads can be replayed for five minutes |
| Malicious Cloudflare account administrator | Attribution and exports only | They can deploy code or delete the Worker. Not preventable here |
| Revoked key returns after a rollback | The runbook checks `JOURNAL_OPERATORS` after every rollback | Depends on the operator |
| Point-in-time recovery undoes a resolution or hides a newer entry | The runbook prohibits it; exports show the loss | An administrator can still do it |
| Contact data or secrets exposed | Hashes and IDs only; fixed error text | Free text in `reason` |

**Logging.** Each administrative call logs the command, result code, operation ID and operator ID. It never logs `reason`, signatures or statements.

**Identity limit.** A signature proves use of an enrolled key, not who was at the keyboard. Separation of duties is not provided: one operator can inspect and resolve.

## 8. Test strategy

**Isolation.** No test uses the demonstration Worker's coordinator or worksheet, and no unresolved entry is ever created there. Test keys are generated per run.

| Layer | Environment | Covers |
|---|---|---|
| Unit | Local, in-memory journal | Validation, decisions, digests, concurrency |
| Durable Object | Local `workerd`, a separate object per test, mocked Google API | Signature checks, atomic storage, restart, interruption |
| Deployed | Existing test Worker `google-sheets-crm-mcp-journal-test` | The real remote binding and one full recovery |

Local tests may write an `UNRESOLVED` entry straight into test storage. The deployed test Worker [already holds a blocked journal](../deployment/journal-persistence-verification.md#5-isolation-and-cleanup) from a real interruption, so nothing needs to be faked. It can be used once; repeating it means repeating that document's procedure. The owner approved this plan, but not its execution: deploying to that Worker, restoring its secrets or changing its journal each need explicit approval.

| Area | Required cases |
|---|---|
| **Authorization** | No signature, unknown or revoked key, altered statement, wrong command, wrong target, expired and future times, supplied `operator_id`, bearer token only, empty or invalid operator list |
| **Public surface** | `tools/list` returns exactly three tools. No HTTP path or method on the default export reaches administration. The local configuration has no route and is never deployed |
| **Invalid resolution** | Each field missing or invalid, every disallowed status and decision pair, each acceptance missing or `false`, `PENDING` and final entries, unknown ID |
| **Stale state and concurrency** | Entry changed, sheet changed, two resolutions at once, resolution racing with an add, several unresolved entries, block lifted only after the last |
| **Persistence** | Record and signed request survive eviction and restart, are never pruned at any age, and are readable by the previous journal schema. Exported signatures verify |
| **Interruption and retry** | Stopped before the commit, after the commit and before the reply; failed `sync()`; same request repeated; tool disconnected |
| **Data exposure** | No contact value, token or key in any output, error or log line |
| **No side effects** | `list`, `inspect` and `export` leave storage unchanged. `resolve` sends no Sheets write |

On the demonstration Worker, only `journal list` is run after deployment, with the owner's approval.

## 9. Proposed implementation issues

1. **Access and inspection:** first prove the remote binding on the test Worker, then add signing, enrolment, `list` and `inspect`. Stop and return to ADR-006 if the binding does not work.
2. **Audited resolution:** `resolve`, `export` and the audit records.
3. **Recovery verification:** the runbook, one full recovery on the test Worker, and the public-surface checks.

To confirm in issue 1: the narrowest Cloudflare permission that works, and Ed25519 signing in Node with verification in `workerd`.
