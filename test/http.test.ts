import assert from "node:assert/strict";
import { AddressInfo } from "node:net";
import { test } from "node:test";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { parseChromeArgs } from "../src/config.js";
import { bearerOk, MAX_BODY_BYTES, startHttpServer } from "../src/http.js";

const TOKEN = "t".repeat(40);

function dummyServer(): McpServer {
  const s = new McpServer({ name: "test", version: "0.0.0" });
  s.registerTool("ping", { description: "ping" }, async () => ({ content: [{ type: "text", text: "pong" }] }));
  return s;
}

async function withServer(fn: (url: string) => Promise<void>) {
  const server = await startHttpServer({ host: "127.0.0.1", port: 0, token: TOKEN }, dummyServer);
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    server.close();
  }
}

const MCP_HEADERS = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
};

function rpc(method: string, params: unknown = {}, id = 1) {
  return JSON.stringify({ jsonrpc: "2.0", id, method, params });
}

const INIT = rpc("initialize", {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "t", version: "0" },
});

test("bearerOk: exact token only", () => {
  assert.equal(bearerOk(`Bearer ${TOKEN}`, TOKEN), true);
  assert.equal(bearerOk(`Bearer ${TOKEN}x`, TOKEN), false);
  assert.equal(bearerOk(`bearer ${TOKEN}`, TOKEN), false);
  assert.equal(bearerOk(TOKEN, TOKEN), false);
  assert.equal(bearerOk(undefined, TOKEN), false);
  assert.equal(bearerOk("Bearer ", TOKEN), false);
});

test("HTTP: no token, wrong token, wrong path or method are refused", async () => {
  await withServer(async (base) => {
    assert.equal((await fetch(`${base}/mcp`, { method: "POST", headers: MCP_HEADERS, body: INIT })).status, 401);
    const wrong = { ...MCP_HEADERS, Authorization: "Bearer nope" };
    assert.equal((await fetch(`${base}/mcp`, { method: "POST", headers: wrong, body: INIT })).status, 401);
    const auth = { ...MCP_HEADERS, Authorization: `Bearer ${TOKEN}` };
    assert.equal((await fetch(`${base}/other`, { method: "POST", headers: auth, body: INIT })).status, 404);
    assert.equal((await fetch(`${base}/mcp`, { headers: auth })).status, 405);
    const big = "x".repeat(MAX_BODY_BYTES + 1);
    assert.equal((await fetch(`${base}/mcp`, { method: "POST", headers: auth, body: big })).status, 413);
  });
});

test("HTTP: initialize and call a tool with the token", async () => {
  await withServer(async (base) => {
    const auth = { ...MCP_HEADERS, Authorization: `Bearer ${TOKEN}` };
    const init = await fetch(`${base}/mcp`, { method: "POST", headers: auth, body: INIT });
    assert.equal(init.status, 200);
    assert.equal(((await init.json()) as { result: { serverInfo: { name: string } } }).result.serverInfo.name, "test");
    const call = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { ...auth, "Mcp-Protocol-Version": "2025-06-18" },
      body: rpc("tools/call", { name: "ping", arguments: {} }, 2),
    });
    assert.equal(call.status, 200);
    const out = (await call.json()) as { result: { content: Array<{ text: string }> } };
    assert.equal(out.result.content[0].text, "pong");
  });
});

test("parseChromeArgs: flags only, server-owned flags refused", () => {
  assert.deepEqual(parseChromeArgs(undefined), []);
  assert.deepEqual(parseChromeArgs(" --proxy-server=http://127.0.0.1:3128  --no-sandbox "), [
    "--proxy-server=http://127.0.0.1:3128",
    "--no-sandbox",
  ]);
  assert.throws(() => parseChromeArgs("--remote-debugging-address=0.0.0.0"), /géré par le serveur/);
  assert.throws(() => parseChromeArgs("--user-data-dir=/root"), /géré par le serveur/);
  assert.throws(() => parseChromeArgs("evil"), /drapeau/);
  assert.throws(() => parseChromeArgs("--a;rm"), /drapeau/);
});
