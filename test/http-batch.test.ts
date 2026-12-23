import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mcpRateLimiter, RATE_LIMIT_BURST } from "../src/http/rate-limit";
import { handleRequest } from "../src/http/router";
import { MAX_REQUEST_BODY_BYTES } from "../src/mcp/handler";
import { createTestServiceAccount, serviceAccountJson } from "./helpers/google";
import {
  TEST_SHEET_NAME,
  TEST_SPREADSHEET_ID,
  testContact,
} from "./helpers/sheets";
import { authorizedWorkerFetch } from "./helpers/worker";

const MCP_URL = "http://localhost/mcp";
const TOKEN = "batch-token-Zm9vYmFyYmF6cXV4MDEyMzQ1Njc4OQ";

const call = (name: string, args: object) => ({
  jsonrpc: "2.0",
  id: name,
  method: "tools/call",
  params: { name, arguments: args },
});
const SEARCH = call("search_contacts", { query: "ada" });
const ADD = call("add_contact", {
  idempotency_key: "0f8fad5b-d9cb-469f-a165-70867728950e",
  name: "Grace",
  email: "grace@example.com",
});
const ENHANCE = call("enhance_contact", {
  contact_id: testContact().contact_id,
  expected_record_version: "0".repeat(64),
  fill_fields: { phone: "555 0100" },
  confirm: true,
});
const LIST = { jsonrpc: "2.0", id: "list", method: "tools/list" };
const INITIALIZED = { jsonrpc: "2.0", method: "notifications/initialized" };
const INITIALIZE = {
  jsonrpc: "2.0",
  id: "init",
  method: "initialize",
  params: {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "batch-test", version: "0" },
  },
};

/** Every tool reaches one of these two; both are observed. */
let googleFetch: ReturnType<typeof vi.fn>;
let getByName: ReturnType<typeof vi.fn>;
let configured: Env;

beforeEach(async () => {
  mcpRateLimiter.reset();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  googleFetch = vi.fn(async () => new Response("{}", { status: 400 }));
  vi.stubGlobal("fetch", googleFetch);
  getByName = vi.fn(() => {
    throw new Error("no coordinator in this test");
  });
  configured = {
    ...env,
    MCP_BEARER_TOKEN: TOKEN,
    WRITE_COORDINATOR: { getByName },
    GOOGLE_SERVICE_ACCOUNT_JSON: serviceAccountJson(
      await createTestServiceAccount(),
    ),
    GOOGLE_SPREADSHEET_ID: TEST_SPREADSHEET_ID,
    GOOGLE_SHEET_NAME: TEST_SHEET_NAME,
  } as unknown as Env;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function post(body: BodyInit, headers: Record<string, string> = {}): Request {
  return new Request(MCP_URL, {
    method: "POST",
    headers: {
      authorization: `Bearer ${TOKEN}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body,
  });
}

function send(body: BodyInit, headers?: Record<string, string>) {
  return handleRequest(post(body, headers), configured);
}

async function expectBatchRefused(response: Response): Promise<void> {
  expect(response.status).toBe(400);
  expect(response.headers.get("content-type")).toBe(
    "application/json; charset=utf-8",
  );
  expect(await response.json()).toEqual({
    error: {
      code: "BATCH_NOT_SUPPORTED",
      message:
        "JSON-RPC batches are not supported. Send one message per request.",
    },
  });
  expect(googleFetch).not.toHaveBeenCalled();
  expect(getByName).not.toHaveBeenCalled();
}

describe("JSON-RPC batches", () => {
  it.each<[string, unknown[]]>([
    ["all three tools", [SEARCH, ADD, ENHANCE]],
    ["a request, a notification and a tool call", [LIST, INITIALIZED, ADD]],
    ["initialize and a tool call", [INITIALIZE, ADD]],
    ["a client response and a tool call", [{ ...LIST, result: {} }, SEARCH]],
    ["a valid call and an invalid member", [ADD, 42]],
    ["a nested batch", [[ADD]]],
    ["one tool call", [ADD]],
    ["notifications only", [INITIALIZED, INITIALIZED]],
    ["no messages", []],
    ["100 tool calls", Array(100).fill(SEARCH)],
    ["101 tool calls", Array(101).fill(SEARCH)],
  ])("refuses %s and runs no tool", async (_case, batch) => {
    await expectBatchRefused(await send(JSON.stringify(batch)));
  });

  it("recognises a batch however the body is sent", async () => {
    const json = JSON.stringify([SEARCH, ADD]);
    const chunks = new Response(json).body as ReadableStream;
    await expectBatchRefused(await send(` \r\n\t${json}`));
    await expectBatchRefused(await send(`\uFEFF${json}`));
    await expectBatchRefused(await send(chunks));
    await expectBatchRefused(await send(json, { accept: "*/*" }));
    await expectBatchRefused(await send(json, { "content-type": "text/json" }));
  });

  it("refuses a batch over the body limit with 413, running no tool", async () => {
    const batch = [ADD, { ...LIST, pad: "x".repeat(MAX_REQUEST_BODY_BYTES) }];
    expect((await send(JSON.stringify(batch))).status).toBe(413);
    expect(getByName).not.toHaveBeenCalled();
  });

  it("checks authentication and the rate limit first", async () => {
    const batch = JSON.stringify([SEARCH, ADD]);
    const wrong = { authorization: `Bearer ${TOKEN}A` };
    expect((await send(batch, wrong)).status).toBe(401);
    // A refused batch takes one permit, like any authenticated request.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      for (let i = 0; i < RATE_LIMIT_BURST; i++) {
        await expectBatchRefused(await send(batch));
      }
      expect((await send(batch)).status).toBe(429);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses through the Worker's entry point", async () => {
    await expectBatchRefused(
      await authorizedWorkerFetch(post(JSON.stringify([SEARCH, ADD]))),
    );
  });
});

describe("single requests", () => {
  // Also shows that the two observed calls detect a tool that runs.
  it.each([
    ["search_contacts", SEARCH, () => googleFetch],
    ["add_contact", ADD, () => getByName],
    ["enhance_contact", ENHANCE, () => getByName],
  ])("still runs %s", async (_name, message, reached) => {
    const response = await send(JSON.stringify(message));
    expect(response.status).toBe(200);
    await response.text();
    expect(reached()).toHaveBeenCalled();
  });

  it("still lists the tools, with arrays allowed inside the message", async () => {
    const response = await send(
      JSON.stringify({ ...LIST, params: { _meta: { tags: ["a", "b"] } } }),
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("search_contacts");
  });

  it("leaves malformed JSON to the SDK, even when it starts like a batch", async () => {
    for (const body of ["[", "{", "[1,]", ""]) {
      const response = await send(body);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: -32700 } });
    }
  });
});
