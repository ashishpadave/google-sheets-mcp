# Connect a client to the deployed endpoint

| Setting | Value |
|---|---|
| URL | `https://google-sheets-crm-mcp.ashishpadave.workers.dev/mcp` |
| Transport | Streamable HTTP, stateless |
| Header | `Authorization: Bearer <token>` |

**Status:** verified on the deployed endpoint with MCP Inspector and Claude Code ([results](tool-verification.md)). The Claude Desktop setup has been used with a local Worker only.

## Protect the token

The token gives access to all three tools, including the writes. Google credentials stay on Cloudflare: a client never needs them.

- Use the `https://` URL only. The endpoint also answers plain HTTP, which would send the token unencrypted.
- Never commit the token, or paste it into an issue, PR, screenshot or chat.
- If it may have been exposed, [rotate it](../development/local-development.md#rotating-the-token).

The commands below are for Git Bash. Run the `read` line on its own, paste the token and press Enter. The token is not displayed or saved in the shell history.

```sh
read -rs MCP_TOKEN
export MCP_TOKEN
```

Run `unset MCP_TOKEN` when you finish.

## MCP Inspector

```sh
npx -y @modelcontextprotocol/inspector@2.20.0 --cli \
  https://google-sheets-crm-mcp.ashishpadave.workers.dev/mcp --transport http \
  --header "Authorization: Bearer $MCP_TOKEN" --method tools/list
```

While it runs, the token is visible in this computer's process list. Do not use it on a shared computer.

## Claude Code

Save this as `crm-mcp.json` outside the repository. It names the variable and does not contain the token:

```json
{
  "mcpServers": {
    "google-sheets-crm": {
      "type": "http",
      "url": "https://google-sheets-crm-mcp.ashishpadave.workers.dev/mcp",
      "headers": { "Authorization": "Bearer ${MCP_TOKEN}" }
    }
  }
}
```

Start Claude Code from the same shell with `claude --mcp-config /path/to/crm-mcp.json`.

## Claude Desktop

Follow the [Claude Desktop walkthrough](../demo/search-contacts-demo.md#5-claude-desktop-host-demonstration-windows) from step 2, with two changes:

- In `args`, use the `https://` URL above instead of the local one.
- In `AUTH_HEADER`, use the deployed token, not the one from `.dev.vars`.

The configuration file then contains the token in plain text, so do not share or commit it.

## Before approving a write

`add_contact` and `enhance_contact` change the shared demonstration worksheet. Use synthetic contacts only, and check the exact values before you approve a call. If a tool returns `WRITE_UNRESOLVED`, stop: do not send the write again.
