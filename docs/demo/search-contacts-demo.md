# Demo: read-only contact search

How to reproduce the `search_contacts` evidence for [issue #30](https://github.com/ashishpadave/google-sheets-mcp/issues/30), and the Claude Desktop host walkthrough from [issue #32](https://github.com/ashishpadave/google-sheets-mcp/issues/32). There are four separate kinds of evidence:

| Evidence | Command | Needs credentials or network |
|---|---|---|
| Automated tests | `npm test` (also part of `npm run check`) | No. Local configuration is overridden and outbound `fetch` is refused, even if `.dev.vars` exists |
| Live Google Sheets check | `npm run test:live` | Yes: `.dev.vars` and the dedicated synthetic spreadsheet |
| MCP client demonstration | `npm run dev` + MCP Inspector CLI | Yes, for search results; discovery needs only `MCP_BEARER_TOKEN` |
| MCP host demonstration | `npm run dev` + Claude Desktop through `mcp-remote` | Yes, as for the MCP client demonstration. The first run also downloads `mcp-remote` from npm |

Use synthetic data only. Never point this at a spreadsheet holding real people's details.

## 1. Set up the synthetic spreadsheet

1. In Google Cloud, create or choose a project, enable the **Google Sheets API**, create a service account and download a JSON key. Keep the key file outside the repository.
2. Create a new, dedicated Google spreadsheet.
3. Rename its first tab to `Contacts` (or the name you will put in `GOOGLE_SHEET_NAME`). Use **File → Import → Upload** with [`synthetic-contacts.csv`](synthetic-contacts.csv), choose **Replace current sheet**, and **clear "Convert text to numbers, dates and formulas"**. If that option is left on, Sheets turns phone numbers such as `+44 20 7946 0101` into formulas and timestamps into dates. The adapter then rejects those rows (`SHEET_SCHEMA_MISMATCH`), as it should.
4. Add a second tab named exactly `BadHeader`, with `contact_id`, `name` and `email` in A1:C1 and nothing else. The live check uses it to confirm that a non-contract header is rejected.
5. Share the spreadsheet with the service account's `client_email`. **Viewer** is enough for search. `add_contact` needs **Editor** (see [MCP tools](../architecture/implementation-details.md#mcp-tools)).

The seed holds 25 fictional contacts: three named ones and 22 `Demo Contact NN` rows at `Synthetic Demo Ltd`. Emails use the reserved `example.com`, `example.org` and `example.net` domains. Phone numbers are in Ofcom's drama range (`+44 20 7946 0xxx`) or the US `555-01xx` fictional range. `test/demo/synthetic-contacts.test.ts` checks that every row is a canonical contact.

## 2. Configure the Worker locally

Copy `.dev.vars.example` to `.dev.vars` and fill in the four values, as the [configuration](../development/local-development.md#configuration) section explains. `.dev.vars` is git-ignored. Do not paste its contents into issues, PRs or logs.

## 3. Live Google Sheets check

```sh
npm run test:live
```

This runs [`test/live/search.live.ts`](../../test/live/search.live.ts) in workerd with the bindings from `.dev.vars`. It uses the same composition as the Worker: `getConfig`, the isolate access-token provider, the Google Sheets repository and the application search service. It checks:

- **Worksheet contract.** The configured tab is valid and all 25 contacts are read. A missing tab gives `WORKSHEET_NOT_FOUND`, and the `BadHeader` tab gives `HEADER_MISMATCH`. `findById` returns the exact contact, or `null`.
- **Search.** Each searchable field matches, ignoring case: `LINDQVIST` (name), `example.org` (email), `555 0143` (phone) and `harbourLIGHT` (company). `zephyrnote` appears only in notes and finds nothing. `no-such-contact-xyz` returns `{ "contacts": [], "count": 0 }`. `synthetic demo` returns 20 contacts by default, the first 5 with `limit: 5`, and all 22 with `limit: 100`.
- **No mutation.** The worksheet reads the same before and after searching.

Without a valid `.dev.vars`, it fails with a `ConfigurationError` that names the missing variables, never their values.

`npm run test:live` also runs the live `add_contact` and `enhance_contact` checks, which need the service account as **Editor** ([add_contact demo](add-contact-demo.md#2-live-google-sheets-check), [enhance_contact demo](enhance-contact-demo.md#2-live-google-sheets-check)). With **Viewer** access, run only the read check: `npm run test:live -- test/live/search.live.ts`.

## 4. MCP client demonstration

Start the Worker on localhost only. Every request needs the [bearer token](../development/local-development.md#endpoint-authentication) from `.dev.vars`:

```sh
npm run dev -- --ip 127.0.0.1 --port 8787
```

In another terminal (Git Bash), use [MCP Inspector](https://github.com/modelcontextprotocol/inspector)'s CLI mode (version 2.20.0 was used for the recorded evidence):

```sh
read -rs MCP_TOKEN   # paste the MCP_BEARER_TOKEN value from .dev.vars, then press Enter
inspect() {
  npx -y @modelcontextprotocol/inspector@2.20.0 --cli http://127.0.0.1:8787/mcp --transport http \
    --header "Authorization: Bearer $MCP_TOKEN" "$@"
}

# Without the token: 401
curl -s -i -X POST http://127.0.0.1:8787/mcp

# Tool discovery
inspect --method tools/list

# Search by name, ignoring case
inspect --method tools/call --tool-name search_contacts --tool-arg query=lindqvist

# Result limiting
inspect --method tools/call --tool-name search_contacts --tool-arg "query=synthetic demo" --tool-arg limit=3

# No match: a valid empty result
inspect --method tools/call --tool-name search_contacts --tool-arg query=no-such-contact-xyz

# Invalid input: limit above 100
inspect --method tools/call --tool-name search_contacts --tool-arg query=a --tool-arg limit=101
```

To explore interactively instead, run `npx @modelcontextprotocol/inspector@2.20.0`, choose **Streamable HTTP**, add the header `Authorization` with the value `Bearer <token>` and connect to `http://127.0.0.1:8787/mcp`.

### Expected results

A successful search returns the result twice: as `structuredContent`, and as the same JSON in a text content block.

```json
{
  "contacts": [
    {
      "contact_id": "e295f5df-d624-5d28-a964-24ca409405c5",
      "name": "Mara Lindqvist",
      "email": "mara.lindqvist@example.com",
      "phone": "+44 20 7946 0101",
      "company": "Harbourlight Studio",
      "notes": "Prefers morning calls. Keyword: zephyrnote",
      "created_at": "2026-12-01T09:00:00.000Z",
      "updated_at": ""
    }
  ],
  "count": 1
}
```

A failure is a tool error (`isError: true`) whose text is `{"error":{"code":"…","message":"…"}}`. The code comes from the architecture's error model (for example `CONFIGURATION_ERROR`, `SHEET_NOT_FOUND`, `SHEET_SCHEMA_MISMATCH`, `UPSTREAM_TIMEOUT`), and the message is fixed text. Invalid arguments are rejected by the MCP SDK before the tool runs, with a message that names the failed rule, never the submitted value. The Worker logs one line per tool failure, `{"event":"tool_error","tool":"search_contacts","code":"…","reason":"…"}`, with no contact data, credentials or configured values.

## 5. Claude Desktop host demonstration (Windows)

This section uses Claude Desktop as a real MCP host: Claude decides when to call `search_contacts` while it answers a natural-language request. It was recorded on Windows 11 with the MSIX installation of Claude Desktop.

### How Claude Desktop reaches the Worker

Servers in `claude_desktop_config.json` are local programs that Claude Desktop starts and talks to over stdio. This Worker serves Streamable HTTP instead. [`mcp-remote`](https://www.npmjs.com/package/mcp-remote) bridges the two:

```text
Claude Desktop ──stdio──▶ mcp-remote (local Node process) ──Streamable HTTP──▶ http://127.0.0.1:8787/mcp (wrangler dev)
```

Claude Desktop starts `mcp-remote` through `npx`. The bridge forwards each MCP message to the URL in its arguments and passes the responses back. Both processes run on your machine, and the Worker stays bound to localhost.

### Prerequisites

- Sections 1 and 2 are done: the synthetic spreadsheet exists and `.dev.vars` is filled in. If `npm run test:live` passes, the Worker can read the spreadsheet.
- Claude Desktop is installed and signed in.
- Node.js and npm are installed, so that an `npx.cmd` exists. The bridge runs under the Node installation that this `npx.cmd` belongs to. It does not need to be the project's Node 24, but must be a version `mcp-remote` supports.

### Step 1: Start the Worker on localhost only

The bearer token gives access to all three tools, including the writes. Bind the Worker to `127.0.0.1`, and do not expose it publicly through a tunnel, port forwarding, `--ip 0.0.0.0` or a deployment.

```sh
npm run dev -- --ip 127.0.0.1 --port 8787
```

Leave it running. `curl http://127.0.0.1:8787/health` should return `{"status":"ok"}`.

### Step 2: Find the active configuration file

The location of `claude_desktop_config.json` depends on how Claude Desktop was installed. Identify the file that the app actually reads before you edit anything. Do not assume a path.

- Where Claude Desktop offers it, **Settings → Developer → Edit Config** opens the active file.
- On the recorded MSIX installation, the active file was `%LOCALAPPDATA%\Claude-Data\claude_<id>\claude_desktop_config.json`, where `<id>` is specific to the installation. A file at `%APPDATA%\Claude\claude_desktop_config.json` may also exist on such a machine, and is then not necessarily the one in use.
- The active file is the one Claude Desktop rewrites itself: alongside `mcpServers` it holds the app's own preferences.

That file also holds app preferences and account identifiers. Back it up, change only the `mcpServers` key, and do not paste or commit the whole file.

### Step 3: Add the bridge to `mcpServers`

Find the full path of `npx.cmd` in PowerShell:

```powershell
where.exe npx.cmd
```

Add a server entry with that path to the active file. Keep every other key in the file as it is:

```json
{
  "mcpServers": {
    "google-sheets-crm": {
      "command": "C:\\Program Files\\nodejs\\npx.cmd",
      "args": ["-y", "mcp-remote@0.19.0", "http://127.0.0.1:8787/mcp", "--header", "Authorization:${AUTH_HEADER}"],
      "env": { "AUTH_HEADER": "Bearer <MCP_BEARER_TOKEN from .dev.vars>" }
    }
  }
}
```

- Replace the `command` value with your own `where.exe` result, doubling each backslash for JSON. With nvm for Windows, for example, it is the `npx.cmd` in the nvm symlink folder rather than under `Program Files`.
- Use the explicit `npx.cmd` path rather than a bare `"npx"`. Claude Desktop does not necessarily see the same `PATH` as your terminal, and a bare command may not start.
- `google-sheets-crm` is only the name Claude Desktop shows for the server.
- `mcp-remote` 0.19.0 was the version used for the recorded evidence. Pinning it keeps the bridge from changing between runs.
- `AUTH_HEADER` holds the word `Bearer`, a space and the token. `mcp-remote` substitutes it into the header. Keep the space out of `args`, because Claude Desktop on Windows can split an argument at a space. The file now holds a secret: do not share it.
- The recorded run below predates endpoint authentication and used no header.
- The URL uses `127.0.0.1`, matching the address the Worker is bound to.

### Step 4: Restart Claude Desktop and check the tool

Quit Claude Desktop completely, for example from its system-tray icon, because closing the window can leave it running. Then start it again.

In a new conversation, open the connectors or tools menu. `google-sheets-crm` should be listed and enabled, with the `search_contacts` tool. The Worker's terminal logs `POST /mcp` requests as Claude Desktop connects and lists the tools.

### Step 5: Ask a natural-language question

Example prompt:

> Search the CRM for contacts associated with Harbour Light. Show their names, email addresses, phone numbers and companies.

Expected behaviour with the synthetic seed:

- Claude calls `search_contacts`, sometimes several times, and answers with two contacts at **Harbourlight Studio**: Mara Lindqvist (`mara.lindqvist@example.com`, `+44 20 7946 0101`) and Ines Varga (`ines.varga@example.net`, no phone on record).
- Claude Desktop may ask for permission before it uses the tool the first time.
- Each tool call in the conversation can be expanded to show its arguments and the JSON the server returned. That JSON, not Claude's summary of it, is the server's output.

![Claude Desktop answering the Harbour Light prompt with two Harbourlight Studio contacts after a first search found no exact match and Claude made follow-up searches](screenshots/claude-desktop-search-contacts.png)

In the recorded run, the seed spells the company as one word, `Harbourlight`, so the query `Harbour Light` with a space matched nothing. Claude then made follow-up searches, reporting that it had tried `Harbour`, `Harbor` and `Light`, and combined the results. The screenshot shows these as two collapsed groups, *Loaded tools, used google-sheets-crm* and *Used google-sheets-crm 3 times*. The individual calls were not expanded for the recording, so the guide does not state an exact number. Other runs and models may choose different terms or a different number of calls.

### What the server does and what Claude does

| | MCP server (`search_contacts`) | Claude Desktop (MCP host and model) |
|---|---|---|
| Input | One `query` string and an optional `limit` | A natural-language request |
| Matching | Deterministic, case-insensitive substring matching of the whole query against name, email, phone and company. Notes are not searched | None of its own. It chooses which queries to send |
| Spelling variants, word splitting, synonyms | None. `Harbour Light` does not match `Harbourlight` | May retry with alternative terms, as in the recorded run |
| Result | Matching contacts in worksheet order, up to `limit` (default 20, at most 100), as JSON | Model-written text summarising one or more tool results |
| Repeatability | The same query and worksheet always return the same result | May vary between runs |

The server does not implement fuzzy or semantic search. When Claude finds a contact that the user's exact wording would not, that comes from host-side reasoning and repeated substring searches, not from the MCP server.

### Troubleshooting

- **`google-sheets-crm` is not listed.** The wrong configuration file was edited, the JSON is invalid (a trailing comma or single backslashes in the path), or Claude Desktop was not fully restarted. Check which file is active (Step 2).
- **The server fails to start.** The `command` path is wrong, or `npx` could not download `mcp-remote`. Run the same command in PowerShell, with the path and arguments from your configuration, to see the error directly. Stop it with Ctrl+C afterwards.
- **`401 UNAUTHENTICATED`, or `mcp-remote` tries to open an OAuth login.** The token in `AUTH_HEADER` is missing or differs from the one in `.dev.vars`. Correct it and restart Claude Desktop. This server does not support OAuth.
- **`500 CONFIGURATION_ERROR` for every request.** `MCP_BEARER_TOKEN` is missing or invalid in `.dev.vars`.
- **Connection refused.** The Worker is not running, or it is bound to a different address or port from the URL in `args`. Check `http://127.0.0.1:8787/health`.
- **The tool returns an error.** The error codes are the ones described under [Expected results](#expected-results). Fix `.dev.vars` or the spreadsheet sharing, then confirm with `npm run test:live`.
- **Reading logs.** Where to find Claude Desktop's logs depends on the app version and installation. Some versions link to them from **Settings → Developer**, but the version used for the recorded run had no Developer section. On that installation the logs were in `%LOCALAPPDATA%\Claude\Logs`: `main.log` held the startup diagnostics, `mcp.log` could be empty, and a separate log for each MCP server was not necessarily present. If none of these help, the Worker's terminal and running the `command` by hand (above) are the more reliable checks. The Worker's own log lines contain no contact data or credentials, but Claude Desktop's logs can include local paths and full tool results. Read them locally. Do not paste them, `.dev.vars` or the configuration file into issues, PRs or chats. An error code and a short description are enough.
- Do not fix connection problems by exposing the Worker beyond localhost.
