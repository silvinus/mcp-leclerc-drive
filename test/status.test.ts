import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { startHttpServer } from "../src/http.js";
import { StatusLog } from "../src/status.js";
import { Cart, Product } from "../src/types.js";

const journal = () => join(mkdtempSync(join(tmpdir(), "leclerc-test-status-")), "sub", "prix.jsonl");

function product(id: string, price: number, extra: Partial<Product> = {}): Product {
  return { id, label: `Produit ${id}`, price, available: true, ...extra };
}

/** A clock the test moves by hand. */
function clock(start: string) {
  let now = new Date(start);
  return {
    now: () => now,
    set: (iso: string) => {
      now = new Date(iso);
    },
  };
}

function cartOf(lines: Array<[Product, number]>): Cart {
  const items = lines.map(([p, q]) => ({ product: p, quantity: q, lineTotal: Math.round(p.price * q * 100) / 100 }));
  return {
    items,
    itemCount: items.reduce((s, i) => s + i.quantity, 0),
    total: Math.round(items.reduce((s, i) => s + i.lineTotal, 0) * 100) / 100,
    storeId: "024201",
  };
}

test("prices are journaled once per product and day, again only when the price moves", () => {
  const f = journal();
  const c = clock("2026-12-01T10:00:00");
  const log = new StatusLog(f, c.now);
  log.recordProducts([product("1", 2.5, { pricePerUnit: "10,00 € / kg", pricePerUnitValue: 10 }), product("2", 1)]);
  log.recordProducts([product("1", 2.5), product("2", 1)]);
  assert.equal(readFileSync(f, "utf8").trim().split("\n").length, 2);
  log.recordProducts([product("1", 2.3, { offer: "Avantage immédiat de 10%" })]);
  const lines = readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.length, 3);
  assert.deepEqual(lines[0], { date: "2026-12-01", productId: "1", label: "Produit 1", price: 2.5, unitPrice: 10, unit: "kg", promo: false });
  assert.equal(lines[2].promo, true);
  // Nothing invalid gets in: no price, an id that is not digits.
  log.recordProducts([product("3", 0), product("x; rm", 1)]);
  assert.equal(readFileSync(f, "utf8").trim().split("\n").length, 3);
});

test("the snapshot tracks cart and usual products, with their history, and survives a restart", () => {
  const f = journal();
  const c = clock("2026-11-01T09:00:00");
  let log = new StatusLog(f, c.now);
  log.recordCart(cartOf([[product("10", 2), 2]]));
  log.recordProducts([product("20", 5), product("30", 3)]);
  c.set("2026-12-01T09:00:00");
  log.recordProducts([product("10", 2.4), product("20", 4.5), product("30", 3)]);

  // A restart reads the journal back.
  log = new StatusLog(f, c.now);
  const snap = log.snapshot("9.9.9", ["20"]);
  assert.deepEqual(
    snap.products.map((p) => p.id).sort(),
    ["10", "20"], // 30 was only searched: not tracked
  );
  const p10 = snap.products.find((p) => p.id === "10")!;
  assert.equal(p10.price, 2.4);
  assert.equal(p10.firstPrice, 2);
  assert.equal(p10.min, 2);
  assert.equal(p10.max, 2.4);
  assert.deepEqual(p10.history, [
    ["2026-11-01", 2],
    ["2026-12-01", 2.4],
  ]);
  assert.equal(p10.change30d, 0.4);
  assert.deepEqual(snap.dailyCarts, [{ date: "2026-11-01", total: 4, itemCount: 2 }]);
  assert.equal(snap.version, "9.9.9");
});

test("cart changes update the snapshot's cart and the day's total", () => {
  const c = clock("2026-12-02T08:00:00");
  const log = new StatusLog(journal(), c.now);
  assert.equal(log.snapshot("1").cart, null);
  log.recordCart(cartOf([[product("1", 1.5), 1]]));
  const p2 = product("2", 3);
  log.recordChange({ productId: "2", quantity: 2, line: { product: p2, quantity: 2, lineTotal: 6 }, limited: false, cartTotal: 7.5, cartItemCount: 3 });
  let snap = log.snapshot("1");
  assert.equal(snap.cart?.total, 7.5);
  assert.deepEqual(snap.cart?.items.map((i) => [i.id, i.quantity]), [["1", 1], ["2", 2]]);
  log.recordChange({ productId: "1", quantity: 0, limited: false, cartTotal: 6, cartItemCount: 2 });
  snap = log.snapshot("1");
  assert.deepEqual(snap.cart?.items.map((i) => i.id), ["2"]);
  assert.deepEqual(snap.dailyCarts, [{ date: "2026-12-02", total: 6, itemCount: 2 }]);
});

test("a corrupt journal is skipped line by line, never fatal", () => {
  const f = journal();
  new StatusLog(f).recordProducts([product("1", 1)]);
  writeFileSync(
    f,
    readFileSync(f, "utf8") +
      "{not json\n" +
      JSON.stringify({ date: "x", productId: "2", price: 1 }) +
      "\n" +
      JSON.stringify({ date: "2026-12-01", productId: "3", price: -1 }) +
      "\n",
  );
  const log = new StatusLog(f);
  log.recordSuccess(true);
  log.recordError(new Error("bloqué"), true);
  const snap = log.snapshot("1", ["1", "2", "3"]);
  assert.deepEqual(snap.products.map((p) => p.id), ["1"]);
  assert.equal(snap.session.loggedIn, true);
  assert.equal(snap.session.lastError?.blocking, true);
});

test("HTTP /status: its own token, GET only, JSON; absent without a status token", async () => {
  const TOKEN = "m".repeat(40);
  const STATUS = "s".repeat(40);
  const dummy = () => new McpServer({ name: "t", version: "0" });
  const server = await startHttpServer({ host: "127.0.0.1", port: 0, token: TOKEN, statusToken: STATUS }, dummy, () => ({
    ok: 1,
  }));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    assert.equal((await fetch(`${base}/status`)).status, 401);
    // The MCP token does not open /status.
    assert.equal((await fetch(`${base}/status`, { headers: { Authorization: `Bearer ${TOKEN}` } })).status, 401);
    const ok = await fetch(`${base}/status`, { headers: { Authorization: `Bearer ${STATUS}` } });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { ok: 1 });
    assert.equal(
      (await fetch(`${base}/status`, { method: "POST", headers: { Authorization: `Bearer ${STATUS}` }, body: "x" })).status,
      405,
    );
    // The status token does not open /mcp.
    assert.equal(
      (await fetch(`${base}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${STATUS}` }, body: "{}" })).status,
      401,
    );
  } finally {
    server.close();
  }
  const plain = await startHttpServer({ host: "127.0.0.1", port: 0, token: TOKEN }, dummy, () => ({ ok: 1 }));
  try {
    const url = `http://127.0.0.1:${(plain.address() as AddressInfo).port}/status`;
    assert.equal((await fetch(url, { headers: { Authorization: `Bearer ${TOKEN}` } })).status, 404);
  } finally {
    plain.close();
  }
});
