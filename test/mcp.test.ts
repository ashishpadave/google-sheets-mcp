import { exports } from "cloudflare:workers";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_REQUEST_BODY_BYTES } from "../src/mcp/handler";
import { SERVER_INFO } from "../src/mcp/server";

const MCP_URL = "http://localhost/mcp";
const MODERN_REVISION = "2026-07-28";

// Routes the client's HTTP traffic through the Worker's own fetch handler,
// so tests cover the entry point, router and MCP handler together.
const workerFetch = (input: string | URL | Request, init?: RequestInit) =>
  exports.default.fetch(new Request(input, init));

const openClients: Client[] = [];

async function connect(
  options?: ConstructorParameters<typeof Client>[1],
): Promise<Client> {
  const client = new Client(
    { name: "worker-test-client", version: "0.0.0" },
    options,
  );
  const transport = new StreamableHTTPClientTransport(new URL(MCP_URL), {
    fetch: workerFetch,
  });
  await client.connect(transport);
  openClients.push(client);
  return client;
}

function legacyInitializeBody(): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "raw-http-test", version: "0.0.0" },
    },
  });
}

function post(body: string, headers: Record<string, string> = {}) {
  return workerFetch(MCP_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body,
  });
}

afterEach(async () => {
  await Promise.all(openClients.splice(0).map((client) => client.close()));
});

describe("MCP over stateless Streamable HTTP", () => {
  it("serves a client negotiating the 2026-07-28 revision", async () => {
    const client = await connect({
      versionNegotiation: { mode: { pin: MODERN_REVISION } },
    });

    expect(client.getProtocolEra()).toBe("modern");
    expect(client.getNegotiatedProtocolVersion()).toBe(MODERN_REVISION);
    expect(client.getServerVersion()).toMatchObject(SERVER_INFO);
  });

  it("serves a 2025-era client through the initialize handshake", async () => {
    const client = await connect();

    expect(client.getProtocolEra()).toBe("legacy");
    expect(client.getServerVersion()).toMatchObject(SERVER_INFO);
  });

  it("does not issue a session ID for a legacy initialize request", async () => {
    const response = await post(legacyInitializeBody());

    expect(response.status).toBe(200);
    expect(response.headers.has("mcp-session-id")).toBe(false);
    const text = await response.text();
    expect(text).toContain(`"name":"${SERVER_INFO.name}"`);
  });

  it("rejects GET, which would open a session stream, with 405", async () => {
    const response = await workerFetch(MCP_URL, {
      method: "GET",
      headers: { accept: "text/event-stream" },
    });

    expect(response.status).toBe(405);
  });

  it("rejects DELETE, which would terminate a session, with 405", async () => {
    const response = await workerFetch(MCP_URL, { method: "DELETE" });

    expect(response.status).toBe(405);
  });

  it("rejects a non-JSON request body with 415", async () => {
    const response = await post("hello", { "content-type": "text/plain" });

    expect(response.status).toBe(415);
  });

  it("rejects a request body larger than 32 KiB with 413", async () => {
    const oversized = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { padding: "x".repeat(MAX_REQUEST_BODY_BYTES) },
    });

    const response = await post(oversized);

    expect(response.status).toBe(413);
  });
});
