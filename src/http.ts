/**
 * MCP over Streamable HTTP, for a server that runs on another machine than the
 * MCP client (the Home Assistant add-on).
 *
 * - GET /status (only when MCP_STATUS_TOKEN is set): a read-only JSON snapshot
 *   for a dashboard (see status.ts), behind its own bearer token.
 * - POST /mcp. Stateless: each request gets a fresh McpServer and
 *   transport (the SDK forbids reusing a stateless transport); the Chrome session,
 *   request queue and store selection they drive are shared (see index.ts).
 * - Every request must carry `Authorization: Bearer <MCP_TOKEN>`, compared in
 *   constant time. There is no unauthenticated route, no CORS header (a web page
 *   cannot send the Authorization header cross-origin without a preflight that
 *   this server never answers), and the body is capped.
 * - Node's own http module only: the SDK's Node adapter would load @hono/node-server.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, IncomingMessage, Server, ServerResponse } from "node:http";

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";

import { HttpConfig } from "./config.js";

/** Largest request body accepted: a tool call is a few hundred bytes. */
export const MAX_BODY_BYTES = 256 * 1024;

/** Request headers not passed on to the web Request (hop-by-hop, or set from the body). */
const SKIPPED_HEADERS = new Set(["host", "connection", "content-length", "transfer-encoding", "keep-alive", "upgrade"]);

const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest();

/** True when `header` is exactly `Bearer <token>`. Constant time whatever the lengths. */
export function bearerOk(header: string | undefined, token: string): boolean {
  const m = /^Bearer ([\x21-\x7e]+)$/.exec(header ?? "");
  const given = sha256(m ? m[1] : "");
  // Compare digests, so a wrong length takes as long as a wrong token.
  return timingSafeEqual(given, sha256(token)) && m !== null;
}

class BodyTooLarge extends Error {}

/** Past the cap, an oversized body is still read (and dropped) up to this size, so the
 * client gets its 413 instead of a connection reset; beyond it, the connection is cut. */
const DRAIN_LIMIT_BYTES = 4 * 1024 * 1024;

function readBody(req: IncomingMessage, max: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"] ?? "0");
    if (declared > DRAIN_LIMIT_BYTES) {
      reject(new BodyTooLarge());
      req.destroy();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > DRAIN_LIMIT_BYTES) {
        req.destroy();
        reject(new BodyTooLarge());
        return;
      }
      if (size <= max) chunks.push(c);
    });
    req.on("end", () => (size > max ? reject(new BodyTooLarge()) : resolve(Buffer.concat(chunks))));
    req.on("error", reject);
  });
}

function sendText(res: ServerResponse, status: number, text: string, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", ...headers });
  res.end(text);
}

function webHeaders(req: IncomingMessage): Headers {
  const h = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined || SKIPPED_HEADERS.has(name)) continue;
    h.set(name, Array.isArray(value) ? value.join(", ") : value);
  }
  return h;
}

/** Builds the read-only dashboard snapshot (GET /status). */
export type StatusProvider = () => unknown;

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  cfg: HttpConfig,
  create: () => McpServer,
  status?: StatusProvider,
) {
  const path = (req.url ?? "/").split("?")[0];
  if (path === "/status" && cfg.statusToken && status) {
    // Its own token: whoever reads the dashboard cannot drive the cart.
    if (!bearerOk(req.headers.authorization, cfg.statusToken)) {
      return sendText(res, 401, "Unauthorized", { "WWW-Authenticate": 'Bearer realm="mcp-leclerc-drive-status"' });
    }
    if (req.method !== "GET") return sendText(res, 405, "Method not allowed", { Allow: "GET" });
    req.resume();
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(status()));
    return;
  }
  if (path !== "/mcp") return sendText(res, 404, "Not found");
  if (!bearerOk(req.headers.authorization, cfg.token)) {
    return sendText(res, 401, "Unauthorized", { "WWW-Authenticate": 'Bearer realm="mcp-leclerc-drive"' });
  }
  // Stateless server: no standalone SSE stream (GET) and no session to delete (DELETE).
  if (req.method !== "POST") return sendText(res, 405, "Method not allowed", { Allow: "POST" });

  let body: Buffer;
  try {
    body = await readBody(req, MAX_BODY_BYTES);
  } catch (err) {
    if (err instanceof BodyTooLarge) return sendText(res, 413, "Payload too large", { Connection: "close" });
    throw err;
  }

  const server = create();
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
    maxRequestBodySize: MAX_BODY_BYTES,
  });
  res.on("close", () => {
    void server.close().catch(() => undefined);
  });
  await server.connect(transport);
  const response = await transport.handleRequest(
    new Request("http://localhost/mcp", { method: "POST", headers: webHeaders(req), body: new Uint8Array(body) }),
  );
  const out = Buffer.from(await response.arrayBuffer());
  const headers: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    headers[name] = value;
  });
  res.writeHead(response.status, headers);
  res.end(out);
}

/** Listen on cfg.host:cfg.port; resolves once listening. */
export function startHttpServer(
  cfg: HttpConfig,
  create: () => McpServer,
  status?: StatusProvider,
): Promise<Server> {
  const server = createServer((req, res) => {
    handle(req, res, cfg, create, status).catch((err) => {
      console.error("mcp-leclerc-drive: HTTP request failed:", err instanceof Error ? err.message : err);
      if (!res.headersSent) sendText(res, 500, "Internal error");
      else res.end();
    });
  });
  // A cart batch (add_many, 30 products) takes about a minute: leave room.
  server.requestTimeout = 10 * 60 * 1000;
  server.headersTimeout = 30 * 1000;
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(cfg.port, cfg.host, () => resolve(server));
  });
}
