# Demo: read-only contact search

How to reproduce the `search_contacts` evidence for [issue #30](https://github.com/ashishpadave/google-sheets-mcp/issues/30). There are three separate kinds of evidence:

| Evidence | Command | Needs credentials or network |
|---|---|---|
| Automated tests | `npm test` (also part of `npm run check`) | No. Configuration bindings are blanked and outbound `fetch` is refused, even if `.dev.vars` exists |
| Live Google Sheets check | `npm run test:live` | Yes: `.dev.vars` and the dedicated synthetic spreadsheet |
| MCP client demonstration | `npm run dev` + MCP Inspector CLI | Yes, for search results; discovery works without |

Use synthetic data only. Never point this at a spreadsheet holding real people's details.

## 1. Set up the synthetic spreadsheet

1. In Google Cloud, create or choose a project, enable the **Google Sheets API**, create a service account and download a JSON key. Keep the key file outside the repository.
2. Create a new, dedicated Google spreadsheet.
3. Rename its first tab to `Contacts` (or the name you will put in `GOOGLE_SHEET_NAME`). Use **File → Import → Upload** with [`synthetic-contacts.csv`](synthetic-contacts.csv), choose **Replace current sheet**, and **clear "Convert text to numbers, dates and formulas"**. If that option is left on, Sheets turns phone numbers such as `+44 20 7946 0101` into formulas and timestamps into dates. The adapter then rejects those rows (`SHEET_SCHEMA_MISMATCH`), as it should.
4. Add a second tab named exactly `BadHeader`, with `contact_id`, `name` and `email` in A1:C1 and nothing else. The live check uses it to confirm that a non-contract header is rejected.
5. Share the spreadsheet with the service account's `client_email`. **Viewer** is enough for search. Later write tools will need Editor.

The seed holds 25 fictional contacts: three named ones and 22 `Demo Contact NN` rows at `Synthetic Demo Ltd`. Emails use the reserved `example.com`, `example.org` and `example.net` domains. Phone numbers are in Ofcom's drama range (`+44 20 7946 0xxx`) or the US `555-01xx` fictional range. `test/demo/synthetic-contacts.test.ts` checks that every row is a canonical contact.

## 2. Configure the Worker locally

Copy `.dev.vars.example` to `.dev.vars` and fill in the four values, as the README's [Configuration](../../README.md#configuration) section explains. `.dev.vars` is git-ignored. Do not paste its contents into issues, PRs or logs.

## 3. Live Google Sheets check

```sh
npm run test:live
```

This runs [`test/live/search.live.ts`](../../test/live/search.live.ts) in workerd with the bindings from `.dev.vars`. It uses the same composition as the Worker: `getConfig`, the isolate access-token provider, the Google Sheets repository and the application search service. It checks:

- **Worksheet contract.** The configured tab is valid and all 25 contacts are read. A missing tab gives `WORKSHEET_NOT_FOUND`, and the `BadHeader` tab gives `HEADER_MISMATCH`. `findById` returns the exact contact, or `null`.
- **Search.** Each searchable field matches, ignoring case: `LINDQVIST` (name), `example.org` (email), `555 0143` (phone) and `harbourLIGHT` (company). `zephyrnote` appears only in notes and finds nothing. `no-such-contact-xyz` returns `{ "contacts": [], "count": 0 }`. `synthetic demo` returns 20 contacts by default, the first 5 with `limit: 5`, and all 22 with `limit: 100`.
- **No mutation.** The worksheet reads the same before and after searching.

Without a valid `.dev.vars`, it fails with a `ConfigurationError` that names the missing variables, never their values.

## 4. MCP client demonstration

Start the Worker on localhost only. The endpoint has no authentication yet, so do not expose it beyond localhost:

```sh
npm run dev -- --ip 127.0.0.1 --port 8787
```

In another terminal, use [MCP Inspector](https://github.com/modelcontextprotocol/inspector)'s CLI mode (version 2.20.0 was used for the recorded evidence):

```sh
INSPECT="npx -y @modelcontextprotocol/inspector@2.20.0 --cli http://127.0.0.1:8787/mcp --transport http"

# Tool discovery
$INSPECT --method tools/list

# Search by name, ignoring case
$INSPECT --method tools/call --tool-name search_contacts --tool-arg query=lindqvist

# Result limiting
$INSPECT --method tools/call --tool-name search_contacts --tool-arg "query=synthetic demo" --tool-arg limit=3

# No match: a valid empty result
$INSPECT --method tools/call --tool-name search_contacts --tool-arg query=no-such-contact-xyz

# Invalid input: limit above 100
$INSPECT --method tools/call --tool-name search_contacts --tool-arg query=a --tool-arg limit=101
```

To explore interactively instead, run `npx @modelcontextprotocol/inspector@2.20.0`, choose **Streamable HTTP** and connect to `http://127.0.0.1:8787/mcp`.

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
