# Local development

How to install, configure and run the Worker on your machine. For checks and tests, see [testing](testing.md). For a deployed Worker, see the [Cloudflare deployment guide](../deployment/cloudflare-deployment.md).

Everything below runs locally. No Cloudflare account is needed. The tests need no Google credentials or network access, and `npm run dev` starts without them. `/mcp` needs a valid `MCP_BEARER_TOKEN` in the [configuration](#configuration) and rejects every request without one. The Google values are read only by a tool call; without them, the call returns a `CONFIGURATION_ERROR` tool error.

## Prerequisites

- **Node.js 24 LTS.** The exact version is in [`.nvmrc`](../../.nvmrc) (`nvm use` picks it up). `package.json` requires `^24.0.0`, and [`.npmrc`](../../.npmrc) sets `engine-strict`, so other Node versions are refused. Vitest 5 does not support Node 23.
- **npm**, the version bundled with Node 24.
- Wrangler, TypeScript and Vitest are installed as project dependencies. Nothing needs to be installed globally.

## Install

```sh
npm ci
```

`npm ci` installs exactly what the committed `package-lock.json` records. Versions are pinned exactly. Package install scripts are disabled (`ignore-scripts=true`); the tooling does not need them.

## Run locally

```sh
npm run dev
```

This starts the Worker under `wrangler dev` on the local Workers runtime (`workerd`) at <http://localhost:8787>.

| Route | Behaviour |
|---|---|
| `GET /health` | `200 {"status":"ok"}`. No authentication. Calls no external service |
| `POST /mcp` | MCP Streamable HTTP endpoint, stateless. Requires the [bearer token](#endpoint-authentication). Serves the [`search_contacts`, `add_contact` and `enhance_contact`](../architecture/implementation-details.md#mcp-tools) tools |
| anything else | `404` with a JSON error |

Check it with an MCP client such as MCP Inspector (Streamable HTTP, URL `http://localhost:8787/mcp`, header `Authorization: Bearer <token>`), or with curl:

```sh
read -rs MCP_TOKEN   # paste the MCP_BEARER_TOKEN value from .dev.vars, then press Enter
curl -s http://localhost:8787/mcp \
  -H "authorization: Bearer $MCP_TOKEN" \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"curl","version":"0"}}}'
```

**How the MCP endpoint works.** It uses the official SDK's `createMcpHandler` and builds a new server instance for every request, so no session or protocol state is kept between requests.

- Clients on protocol revision 2026-07-28 are served without an initialization handshake.
- 2025-era clients send `initialize` and are served by the SDK's stateless fallback. No `Mcp-Session-Id` is issued, and authenticated `GET` and `DELETE` requests return `405`.
- Request bodies are limited to 32 KiB.
- JSON-RPC batches are not supported. A `POST` whose body is a JSON array, of any length, is refused before the SDK sees it, and none of its messages runs. The answer is `400` with this body:

  ```json
  {"error":{"code":"BATCH_NOT_SUPPORTED","message":"JSON-RPC batches are not supported. Send one message per request."}}
  ```

  Authentication (`401`) and the rate limit (`429`) are checked first, and a body over 32 KiB is answered with `413`.

## Endpoint authentication

Every request to `/mcp`, whatever its method, must send `Authorization: Bearer <MCP_BEARER_TOKEN>` (ADR-002, FR-05). [`src/http/authentication.ts`](../../src/http/authentication.ts) checks it before any MCP handling, so an unauthenticated caller can neither discover nor call a tool.

| Request or configuration | Answer |
|---|---|
| Header missing, malformed or with the wrong token | `401`, `WWW-Authenticate: Bearer`, code `UNAUTHENTICATED`. The answer is the same in each case |
| `MCP_BEARER_TOKEN` missing or invalid on the server | `500`, code `CONFIGURATION_ERROR`, for every request. One log line names the variable, never its value |
| Correct token | Handled by the MCP endpoint, within the [rate limit](#rate-limit) |

- The SHA-256 digests of the two tokens are compared with the Workers runtime's `crypto.subtle.timingSafeEqual`, so timing reveals neither the token's length nor how much of it matched.
- Tokens and `Authorization` headers are never logged or returned. A token in the URL is not accepted.
- **One shared token gives access to all three tools, including the writes.** It does not identify a user. There is no origin check yet, so keep `wrangler dev` on localhost.

### Rotating the token

Rotate the token on a schedule that suits you, and at once if it may have leaked. Only one token is valid at a time, so clients are rejected from the moment the server changes until they are given the new token.

1. **Generate** a new random token: `node -e "console.log(crypto.randomBytes(32).toString('base64url'))"`. Do not put it in a command line, an issue, a PR or a log.
2. **Update the secret.**
   - Local: replace `MCP_BEARER_TOKEN` in `.dev.vars`.
   - Deployed Worker: run `npx wrangler secret put MCP_BEARER_TOKEN` and paste the token at the prompt.
3. **Restart or redeploy.** Locally, stop and restart `npm run dev`. `wrangler secret put` creates and deploys a new Worker version itself. If you use gradual deployments, run `npx wrangler versions secret put MCP_BEARER_TOKEN` instead and deploy that version to 100% of traffic.
4. **Update the clients** with the new token.
5. **Verify both tokens** with the check below: the new one must give `200` and the old one `401`. If the old token still works, the old version is still running: repeat step 3.

The check uses the local endpoint unless `MCP_URL` is set. If you rotated a deployed Worker's token, first set `MCP_URL` to that Worker's endpoint. Use its `https://` address, because plain HTTP would send the token unencrypted:

```sh
export MCP_URL=https://<worker>.<subdomain>.workers.dev/mcp   # deployed Worker only
```

Run `unset MCP_URL` to check the local endpoint again. The check prints the endpoint it uses, and keeps the token out of the process list.

```sh
check() {   # paste a token, then press Enter; prints the endpoint and the HTTP status
  local url="${MCP_URL:-http://127.0.0.1:8787/mcp}"
  echo "Endpoint: $url"
  read -rs TOKEN
  printf 'authorization: Bearer %s\n' "$TOKEN" | curl -s -o /dev/null -w '%{http_code}\n' "$url" \
    -H @- \
    -H 'content-type: application/json' \
    -H 'accept: application/json, text/event-stream' \
    -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"curl","version":"0"}}}'
  unset TOKEN
}
check   # new token: 200
check   # old token: 401
```

## Rate limit

Authenticated requests to `/mcp` are limited to **60 per minute with a burst of 10**, per bearer token and Workers isolate ([`src/http/rate-limit.ts`](../../src/http/rate-limit.ts)).

- **Accounting.** A token bucket holds 10 permits and regains one every second. Ten requests may arrive at once, then one per second; at most 70 are admitted in any 60 seconds.
- **What counts.** Every authenticated HTTP request takes one permit, whatever its method or result. This includes `initialize`, notifications and `tools/list`, so connecting uses part of the burst. A refused batch also takes one. Since batches are refused, one permit allows at most one tool call. Requests answered `401`, `500` for a missing or invalid `MCP_BEARER_TOKEN`, or `429` take none, and neither does `/health`.
- **Over the limit.** The answer is `429` with code `RATE_LIMITED`. `Retry-After` gives the whole seconds until a request will be admitted, if no other request takes that permit first. The request never reaches a tool, so it is safe to send again.
- **Token handling.** Authentication runs first and does not depend on the limit. The limiter keeps only the SHA-256 digest of the accepted token, in memory, and logs nothing.

Limitations:

- **It is not a global limit.** Each isolate counts separately and starts again when Cloudflare evicts it, so a client served by several isolates can exceed 60 per minute. It is a safeguard for the demonstration, not protection against abuse.
- **Unauthenticated requests are not limited.** They are rejected before any MCP handling, but still use the Worker's request quota.

## Configuration

The Worker reads four values. Locally they live in `.dev.vars`, which Git ignores; in a deployment the two credentials are Worker secrets and the two Google Sheets values are Worker variables ([deployment guide](../deployment/cloudflare-deployment.md#3-variables-and-secrets)). Never commit them, and never put them in `wrangler.jsonc`.

| Variable | Holds | Validation |
|---|---|---|
| `GOOGLE_SERVICE_ACCOUNT_JSON` | The service account's JSON key file, unchanged | JSON object; `type` is `service_account`; `client_email` is a `*.gserviceaccount.com` address; `private_key` is an unencrypted PKCS#8 PEM. Other fields are ignored, including `token_uri`: the token endpoint is fixed in code |
| `GOOGLE_SPREADSHEET_ID` | The spreadsheet ID from its URL | 20–128 letters, digits, `-` or `_` |
| `GOOGLE_SHEET_NAME` | The worksheet (tab) title | 1–100 printable characters, not only spaces |
| `MCP_BEARER_TOKEN` | The MCP endpoint's bearer token | 32–512 characters from `A–Z a–z 0–9 - . _ ~ + /`, optionally ending in `=`. The placeholder in `.dev.vars.example` is too short on purpose, so it is never accepted |

**Service-account secret format.** One secret, `GOOGLE_SERVICE_ACCOUNT_JSON`, holds the key file exactly as Google issues it. Separate email and private-key secrets are not supported. A typical key file is about 2.3 KB, within Cloudflare's 5 KB limit for one secret.

Set up locally:

1. Copy [`.dev.vars.example`](../../.dev.vars.example) to `.dev.vars`.
2. Replace `GOOGLE_SERVICE_ACCOUNT_JSON` with the contents of your key file, keeping the **single quotes** around it. The JSON may stay on several lines. Double quotes do not work: `.dev.vars` would turn the key's `\n` escapes into real line breaks, which JSON does not allow.
3. Keep the downloaded key file outside the repository, and share only the demonstration spreadsheet with the service account.
4. Fill in the spreadsheet ID, the sheet name and a bearer token of at least 32 random characters, for example from `node -e "console.log(crypto.randomBytes(32).toString('base64url'))"`.

**How configuration is validated.** Authentication validates `MCP_BEARER_TOKEN` on every `/mcp` request, independently of the Google values. A Worker has no startup phase, so `getConfig(env)` in [`src/config/config.ts`](../../src/config/config.ts) validates the values the first time they are needed and caches the result for that `env`. Missing or malformed values raise a `ConfigurationError` (`code: "CONFIGURATION_ERROR"`) that lists every problem by variable name. The error never contains a configured value, so it is safe to log.

## Deploying

Local work never deploys anything. Running `wrangler deploy` with a logged-in account publishes a new version of the demonstration Worker, so do not run it without the owner's approval. There is deliberately no deploy script. `npm run deploy:check` bundles the Worker and validates the configuration without uploading anything or needing an account.

The [Cloudflare deployment guide](../deployment/cloudflare-deployment.md) covers prerequisites, variables and secrets, redeploying without losing the write journal, rollback and known limitations. To connect a client, see [client setup](../deployment/client-setup.md).

## Next steps

- [Testing](testing.md): routine checks and the opt-in live tests.
- [Implementation details](../architecture/implementation-details.md): the MCP tool reference and how each part works.
- [Search](../demo/search-contacts-demo.md), [add_contact](../demo/add-contact-demo.md) and [enhance_contact](../demo/enhance-contact-demo.md) demos: walkthroughs with synthetic data.
