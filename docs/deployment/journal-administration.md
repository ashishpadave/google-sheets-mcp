# Journal administration: list and inspect

**Status: `list` and `inspect` implemented and verified on the isolated test Worker. Administration is now turned off again (`[]`) and is not deployed to the demonstration Worker. `resolve` and `export` are deferred, not scheduled MVP work.** Issue [#64](https://github.com/ashishpadave/google-sheets-mcp/issues/64); design in [ADR-006](../architecture/decisions/ADR-006-operator-journal-recovery.md) and the [journal recovery design](../architecture/journal-recovery-design.md).

The operator tool shows why writes are blocked. It only reads: it cannot resolve an entry yet. It reaches the isolated test Worker only.

## 1. What you need

| Item | Where |
|---|---|
| Node 24 and this repository, with `npm ci` done | Your machine |
| A Cloudflare login or token with *Workers Scripts: Edit* on the whole account ([why](journal-access-proof.md#5-cloudflare-permission)) | `wrangler login`, or environment variables for one session |
| An operator key | `operator-key.json` in the operator folder, encrypted with your passphrase |
| The expected object ID | `targets.json` in the operator folder |
| Your public key, enrolled and deployed | `JOURNAL_OPERATORS` in `wrangler.jsonc` |

The operator folder is `.google-sheets-crm-journal` in your home folder. Set `JOURNAL_OPERATOR_HOME` to use another one. The tool refuses a folder inside the repository.

The tool does not use the MCP bearer token or the Google key.

## 2. Set up an operator

1. **Create a key.** Run this in a terminal and choose a passphrase of at least 12 characters. It never replaces an existing key.

   ```sh
   node admin/journal.ts keygen
   ```

2. **Enrol the public key.** Add the item it prints to `JOURNAL_OPERATORS` in `wrangler.jsonc`, through a reviewed pull request. Replace the ID with a pseudonym: lowercase letters, digits and hyphens, never an email address.

   ```jsonc
   "vars": {
     "JOURNAL_OPERATORS": [
       { "operator_id": "operator-1", "public_key": "PUBLIC_KEY" }
     ]
   },
   ```

   Then run `npm run types` and commit the result. The generated type changes when the list goes from empty to not empty, or back.
3. **Deploy.** This needs the owner's approval. For the test Worker, follow [the safe procedure](journal-access-proof.md#4-deploy-the-entrypoint-to-the-test-worker-requires-approval), which copies the list from `wrangler.jsonc`.
4. **Record the expected object ID** in `targets.json`. Take it from the namespace's object list in the Cloudflare dashboard, not from this tool.

   ```json
   { "test": "EXPECTED_OBJECT_ID" }
   ```

**Key handling**

- Never commit, send or paste the key file or the passphrase. The tool asks for the passphrase and does not accept it as an argument.
- The key file is encrypted, but Windows does not apply the tool's owner-only file mode. Keep the folder in your own user profile.
- **If a key is lost or exposed,** revoke it (below), then create and enrol a new one.

### Revoke a key

**Status: verified on the test Worker with a normal deployment.** `immediate` mode, below, has not been tried. The table in the next section shows the results.

1. Remove the operator's item from `JOURNAL_OPERATORS`. For the last operator, leave an empty list, `[]`, which turns administration off. **Never remove the variable itself:** the deployed list would stay in force.
2. Run `npm run types`, and merge the change through a reviewed pull request.
3. Deploy, with the owner's approval. **A normal deployment is not immediate:** a coordinator that is running can keep the old list for up to five minutes ([Cloudflare's default](https://developers.cloudflare.com/durable-objects/deployments/durable-objects-code-updates/)), and each request can keep it running. Either wait five minutes, or, for an exposed key, add this to the deploy command:

   ```sh
   --durable-objects-code-update-mode immediate
   ```

   It restarts the coordinator at once. A write in progress is then interrupted and may end as `UNRESOLVED`, which blocks writes. Do not make it the default.
4. Check the deployed list with `npx wrangler versions view VERSION_ID --name WORKER_NAME`. Then have the operator run `list` with the revoked key, if that is safe. It must give `UNAUTHORIZED`, or `ADMIN_DISABLED` for an empty list.

After any rollback, check the list again: an older version brings its own list back.

### What is verified about the operator list

`wrangler.jsonc` uses `keep_vars`, which tells Cloudflare to keep stored values that a deployment does not send.

| Case | Sent by Wrangler 4.176.2 (`deploy --dry-run --outfile`) | Expected on Cloudflare | Verified on Cloudflare |
|---|---|---|---|
| First deployment, `[]` | `JOURNAL_OPERATORS`, empty list | Administration off | Yes, `ADMIN_DISABLED` |
| Enrolment | The full new list | The key works | Yes, `list` and `inspect` |
| Revocation of one key | The full new list, without the key | `UNAUTHORIZED` | Yes, when another key replaced it |
| All operators removed, `[]` | `JOURNAL_OPERATORS`, empty list | `ADMIN_DISABLED` | Yes |
| Variable removed from the file | Nothing for it, only the instruction to keep stored values | **The old list stays in force** | Yes, the key still worked |

Verified on 24 December 2026 on the test Worker, in five deployments of commit `83267f1` that differed only in this list. After each one, the owner ran the tool with the same key ([evidence](https://github.com/ashishpadave/google-sheets-mcp/pull/65)).

Local tests show the Worker's half: a restarted object uses the new list, and one that is still running keeps the old list.

## 3. Commands

```sh
node admin/journal.ts list --env test
node admin/journal.ts inspect OPERATION_ID --env test
```

Add `--json` for the full result as JSON.

| Command | Shows |
|---|---|
| `list` | Whether writes are blocked, every `PENDING` and `UNRESOLVED` entry, and the number and keys of unreadable entries |
| `inspect` | One entry in full, its digest, and a fresh check of the sheet |

- A write in progress shows as `PENDING`. Run `list` again before acting on it.
- `inspect` says whether the row matches what the operation wrote (`MATCHES_EXPECTED`, `DIFFERS`, `ABSENT`) or why the sheet could not be read (`UNREADABLE`). It never shows contact values. `ABSENT` is not evidence that the write failed.
- **The test Worker has no Google key,** so `inspect` there returns the entry with `UNREADABLE` and `CONFIGURATION_ERROR`. That is expected.

**Exit codes:** 0 done, 1 refused or failed, 2 wrong usage, 3 the deployed object is not the expected one.

## 4. Errors

| Message | What to do |
|---|---|
| `TARGET_MISMATCH` | Stop. The tool reached another object, and has signed nothing. Check `targets.json` and the Worker's variables |
| `ADMIN_DISABLED` | The deployed operator list is empty or invalid. One invalid item disables the whole list |
| `UNAUTHORIZED` | The Worker does not say why. Check that the key is enrolled and deployed, and that your clock is right to within five minutes |
| `INVALID_REQUEST` | The tool and the deployed version do not match |
| `ENTRY_NOT_FOUND` | Run `list` |
| `JOURNAL_UNREADABLE` | Stop. The stored entry needs a migration plan (ADR-004) |
| `CONFIGURATION_ERROR` | The Worker's spreadsheet ID or worksheet name is not set |
| `INTERNAL_ERROR` | Unexpected. Nothing was changed |
| `No answer from the deployed Worker` | The deployed version may be older than this tool, or the connection was lost. Both commands only read, so run it again |
| `Could not connect through Cloudflare` | Check the Cloudflare login or token |

## 5. How a request is checked

The Durable Object itself makes every check, in this order: the operator list, the request's form and size (16 KiB), the key, the signature, the statement's fields, the command, the object ID, the time and replay. The operator's ID comes from the key that signed. A request that supplies one is refused.

**Replay.** The object remembers each accepted request until it expires, so sending it again is refused. This memory is lost if the object restarts, because a read must not change storage. A captured read could then be repeated, once per restart, until it is five minutes old. The owner accepted this limit, and a test shows it. It would return the same kind of metadata, to someone who already has Cloudflare access to the entrypoint.

**Logging.** One line per signed command: the command, result code, operator ID and operation ID. Statements, signatures and entries are never logged.

## 6. Test it safely

Automated tests use keys made for each run, synthetic contacts and a mocked Google API. They need no account:

```sh
npx vitest run --project operator-tool
npx vitest run test/application/journal-administration.test.ts test/coordinator/journal-admin.test.ts
```

Testing on the deployed test Worker needs an enrolled key and a new deployment approval. Its journal holds a real blocked entry that can be used only once ([why](journal-persistence-verification.md#5-isolation-and-cleanup)). `list` and `inspect` do not change it.

## 7. Limits

- `resolve` and `export` do not exist yet.
- A signature shows which key was used, not who used it. It does not stop a malicious Cloudflare account administrator, who can deploy code.
- The demonstration Worker is not configured in the tool.
