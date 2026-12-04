import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { StatusLog } from "../src/status.js";
import { Cart, Product } from "../src/types.js";
import { dueJobs, parseClock, WatchJob } from "../src/watch.js";

const journal = () => join(mkdtempSync(join(tmpdir(), "leclerc-test-watch-")), "prix.jsonl");
const product = (id: string, price: number, extra: Partial<Product> = {}): Product => ({
  id,
  label: `Produit ${id}`,
  price,
  available: true,
  ...extra,
});
function clock(start: string) {
  let now = new Date(start);
  return { now: () => now, set: (iso: string) => void (now = new Date(iso)) };
}
const cartOf = (lines: Array<[Product, number]>): Cart => {
  const items = lines.map(([p, q]) => ({ product: p, quantity: q, lineTotal: Math.round(p.price * q * 100) / 100 }));
  return { items, itemCount: items.reduce((s, i) => s + i.quantity, 0), total: items.reduce((s, i) => s + i.lineTotal, 0), storeId: "024201" };
};

test("parseClock reads HH:MM only", () => {
  assert.equal(parseClock("08:30"), 510);
  assert.equal(parseClock("8:30"), 510);
  assert.equal(parseClock("23:59"), 1439);
  assert.equal(parseClock("24:00"), undefined);
  assert.equal(parseClock("8h30"), undefined);
  assert.equal(parseClock(undefined), undefined);
});

test("dueJobs: after its time, inside the window, once a day", () => {
  const job: WatchJob = { name: "panier", at: "17:30", run: async () => undefined };
  const last = new Map<string, string>();
  assert.equal(dueJobs(new Date("2026-12-08T17:29:00"), [job], last).length, 0);
  assert.equal(dueJobs(new Date("2026-12-08T17:30:00"), [job], last).length, 1);
  assert.equal(dueJobs(new Date("2026-12-08T19:31:00"), [job], last).length, 0); // window over
  last.set("panier", "2026-12-08");
  assert.equal(dueJobs(new Date("2026-12-08T17:45:00"), [job], last).length, 0); // already ran today
  assert.equal(dueJobs(new Date("2026-12-09T17:45:00"), [job], last).length, 1);
});

test("deals: a usual product on offer, or below every earlier price, is flagged and tracked", () => {
  const c = clock("2026-12-01T08:30:00");
  const log = new StatusLog(journal(), c.now);
  const usuals = [product("10", 2), product("11", 3), product("12", 1.5)];
  log.recordProducts(usuals);
  log.recordUsuals(usuals);
  c.set("2026-12-02T08:30:00");
  log.recordProducts([product("10", 2), product("11", 3), product("12", 1.5)]);
  c.set("2026-12-03T08:30:00");
  log.recordProducts([product("10", 2, { offer: "Avantage immédiat de 20%", promoPrice: 1.6 }), product("11", 2.7), product("12", 1.5)]);
  const snap = log.snapshot("t");
  const byId = new Map(snap.products.map((p) => [p.id, p]));
  assert.deepEqual(byId.get("10")?.deal, { reason: "promo", since: "2026-12-03", offer: "Avantage immédiat de 20%", promoPrice: 1.6 });
  assert.deepEqual(byId.get("11")?.deal, { reason: "prix_bas", since: "2026-12-03", prevMin: 3 });
  assert.equal(byId.has("12"), false, "a usual product with nothing special is not tracked");
  assert.equal(byId.get("10")?.usual, true);
  // Deals come first, and survive a restart (the usual ids are kept next to the journal).
  assert.ok(snap.products[0].deal);
  c.set("2026-12-04T08:30:00");
  log.recordProducts([product("10", 2, { offer: "Avantage immédiat de 20%", promoPrice: 1.6 })]);
  assert.equal(log.snapshot("t").products.find((p) => p.id === "10")?.deal?.since, "2026-12-03");
});

test("the snapshot's cart lines carry their availability and the price they went in at", () => {
  const c = clock("2026-12-08T11:00:00");
  const log = new StatusLog(journal(), c.now);
  log.recordCart(cartOf([[product("1", 2), 1], [product("2", 3), 2]]));
  c.set("2026-12-08T17:30:00");
  log.recordCart(cartOf([[product("1", 2.4), 1], [product("2", 3, { available: false }), 2]]));
  const items = log.snapshot("t").cart?.items ?? [];
  assert.deepEqual(
    items.map((i) => [i.id, i.price, i.addedPrice, i.available]),
    [
      ["1", 2.4, 2, true],
      ["2", 3, 3, false],
    ],
  );
});
