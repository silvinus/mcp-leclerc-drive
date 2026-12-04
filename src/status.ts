/**
 * What the server has seen of Leclerc Drive, for a dashboard (the Home Assistant
 * add-on serves it read-only on GET /status, see http.ts).
 *
 * Nothing here makes a request to Leclerc Drive: prices are noted as searches,
 * offers and cart reads go by, so a dashboard never adds load on the site.
 *
 * - The cart as last read or changed, and the session state (logged in, last
 *   success, last blocking error).
 * - A price journal: one JSON line per product and day (again when its price
 *   changes that day), in a local file. Products that were in the cart, or that
 *   are usual products, are "tracked": the snapshot gives their price history.
 * - The last cart total of each day, as a stand-in for the day's order.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { Cart, CartChange, Product } from "./types.js";

export const PRICE_LOG_FILE = join(homedir(), ".mcp-leclerc-drive", "prix.jsonl");

/** Days of history the snapshot gives for a tracked product, and of daily cart totals. */
export const HISTORY_DAYS = 120;
/** Most tracked products in a snapshot (most recently seen first). */
export const MAX_TRACKED = 80;

export interface PriceObservation {
  /** Day, YYYY-MM-DD (local time). */
  date: string;
  productId: string;
  label: string;
  price: number;
  unitPrice?: number;
  /** "kg", "l", "pièce"… as the site states it. */
  unit?: string;
  promo: boolean;
  promoPrice?: number;
  /** The site's offer text, when the product is on offer. */
  offer?: string;
  /** Seen as a cart line. */
  inCart?: boolean;
}

/** Why a usual product of the account stands out today. */
export interface Deal {
  /** "promo": on offer; "prix_bas": below every price seen on earlier days. */
  reason: "promo" | "prix_bas";
  /** First day of the current run of days the deal held. */
  since: string;
  offer?: string;
  promoPrice?: number;
  /** Lowest price seen on earlier days ("prix_bas"). */
  prevMin?: number;
}

export interface TrackedProduct {
  id: string;
  label: string;
  price: number;
  unitPrice?: number;
  unit?: string;
  promo: boolean;
  lastSeen: string;
  firstSeen: string;
  firstPrice: number;
  min: number;
  max: number;
  /** Price change in euros against the first price seen in the last 30 days. */
  change30d: number;
  /** One point per day the price was seen: [date, price]. */
  history: Array<[string, number]>;
  /** A usual product of the Leclerc account (its "Mes produits habituels" page). */
  usual?: boolean;
  /** Set when that usual product is a good buy today. */
  deal?: Deal;
}

export interface StatusSnapshot {
  version: string;
  generated: string;
  storeId?: string;
  session: {
    loggedIn: boolean | null;
    lastOk: string | null;
    lastError: { at: string; message: string; blocking: boolean } | null;
  };
  cart: {
    at: string;
    total: number;
    itemCount: number;
    lines: number;
    items: Array<{
      id: string;
      label: string;
      quantity: number;
      price: number;
      lineTotal: number;
      /** Orderable when the cart was read. */
      available?: boolean;
      /** Unit price when the line went into the cart (first cart reading of the day). */
      addedPrice?: number;
    }>;
  } | null;
  dailyCarts: Array<{ date: string; total: number; itemCount: number }>;
  products: TrackedProduct[];
}

/** YYYY-MM-DD in local time. */
export function localDay(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function daysBefore(day: string, n: number): string {
  const [y, m, d] = day.split("-").map(Number);
  return localDay(new Date(y, m - 1, d - n));
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** "1,29 € / l" → "l"; anything unreadable → undefined. */
function unitOf(pricePerUnit: string | undefined): string | undefined {
  const m = /\/\s*([^\s/]{1,12})\s*$/.exec(pricePerUnit ?? "");
  return m ? m[1] : undefined;
}

function observationOf(p: Product, day: string, inCart: boolean): PriceObservation | undefined {
  if (!/^\d{1,12}$/.test(p.id) || !(p.price > 0)) return undefined;
  const o: PriceObservation = {
    date: day,
    productId: p.id,
    label: p.label.slice(0, 200),
    price: round2(p.price),
    promo: Boolean(p.offer) || (p.promoPrice !== undefined && p.promoPrice < p.price),
  };
  if (p.pricePerUnitValue !== undefined && p.pricePerUnitValue > 0) o.unitPrice = round2(p.pricePerUnitValue);
  const unit = unitOf(p.pricePerUnit);
  if (unit) o.unit = unit;
  if (p.promoPrice !== undefined && p.promoPrice > 0) o.promoPrice = round2(p.promoPrice);
  if (p.offer) o.offer = p.offer.slice(0, 160);
  if (inCart) o.inCart = true;
  return o;
}

/** A journal line, validated; anything else (hand edits, a torn last line) is skipped. */
function parseLine(line: string): PriceObservation | undefined {
  try {
    const o = JSON.parse(line) as Record<string, unknown>;
    if (typeof o.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(o.date)) return undefined;
    if (typeof o.productId !== "string" || !/^\d{1,12}$/.test(o.productId)) return undefined;
    if (typeof o.price !== "number" || !(o.price > 0) || o.price > 10000) return undefined;
    return {
      date: o.date,
      productId: o.productId,
      label: typeof o.label === "string" ? o.label.slice(0, 200) : o.productId,
      price: o.price,
      unitPrice: typeof o.unitPrice === "number" && o.unitPrice > 0 ? o.unitPrice : undefined,
      unit: typeof o.unit === "string" ? o.unit.slice(0, 12) : undefined,
      promo: o.promo === true,
      promoPrice: typeof o.promoPrice === "number" && o.promoPrice > 0 ? o.promoPrice : undefined,
      offer: typeof o.offer === "string" ? o.offer.slice(0, 160) : undefined,
      inCart: o.inCart === true ? true : undefined,
    };
  } catch {
    return undefined;
  }
}

/** A daily-cart line, validated. */
function parseCartLine(line: string): { date: string; total: number; itemCount: number } | undefined {
  try {
    const o = JSON.parse(line) as Record<string, unknown>;
    if (typeof o.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(o.date)) return undefined;
    if (typeof o.total !== "number" || !(o.total >= 0) || o.total > 100000) return undefined;
    const itemCount = typeof o.itemCount === "number" && o.itemCount >= 0 ? Math.floor(o.itemCount) : 0;
    return { date: o.date, total: o.total, itemCount };
  } catch {
    return undefined;
  }
}

export class StatusLog {
  private readonly byProduct = new Map<string, PriceObservation[]>();
  private readonly inCartIds = new Set<string>();
  private readonly dailyCarts = new Map<string, { total: number; itemCount: number }>();
  private cart: StatusSnapshot["cart"] = null;
  private storeId?: string;
  private loggedIn: boolean | null = null;
  private lastOk: string | null = null;
  private lastError: StatusSnapshot["session"]["lastError"] = null;
  private writeFailed = false;
  /** The Leclerc account's usual products, as last read (kept across restarts). */
  private leclercUsualIds = new Set<string>();

  /** The daily cart totals, next to the price journal. */
  private readonly cartsFile: string;
  /** The ids of the account's usual products, next to the price journal. */
  private readonly usualsFile: string;

  constructor(
    private readonly file: string = PRICE_LOG_FILE,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.cartsFile = join(dirname(file), "paniers.jsonl");
    this.usualsFile = join(dirname(file), "habituels-leclerc.json");
    this.load();
  }

  private load(): void {
    try {
      if (!existsSync(this.file)) return;
      for (const line of readFileSync(this.file, "utf8").split("\n")) {
        const o = line.trim() ? parseLine(line) : undefined;
        if (o) this.remember(o);
      }
    } catch {
      /* unreadable journal: start from nothing rather than fail */
    }
    try {
      if (!existsSync(this.cartsFile)) return;
      for (const line of readFileSync(this.cartsFile, "utf8").split("\n")) {
        const c = line.trim() ? parseCartLine(line) : undefined;
        if (c) this.dailyCarts.set(c.date, { total: c.total, itemCount: c.itemCount }); // a day's last line wins
      }
    } catch {
      /* unreadable: no daily totals */
    }
    try {
      if (existsSync(this.usualsFile)) {
        const ids = JSON.parse(readFileSync(this.usualsFile, "utf8")) as unknown;
        if (Array.isArray(ids)) {
          this.leclercUsualIds = new Set(ids.filter((x): x is string => typeof x === "string" && /^\d{1,12}$/.test(x)));
        }
      }
    } catch {
      /* unreadable: no usual products until the next read */
    }
  }

  /** The account's usual products, just read from its page (their prices go through recordProducts). */
  recordUsuals(products: Product[]): void {
    const ids = products.map((p) => p.id).filter((id) => /^\d{1,12}$/.test(id));
    if (ids.length === 0) return;
    this.leclercUsualIds = new Set(ids);
    if (this.writeFailed) return;
    try {
      mkdirSync(dirname(this.usualsFile), { recursive: true });
      writeFileSync(this.usualsFile, JSON.stringify([...this.leclercUsualIds]), "utf8");
    } catch (err) {
      this.writeFailed = true;
      console.error("mcp-leclerc-drive: habituels non écrits :", err instanceof Error ? err.message : err);
    }
  }

  /**
   * Is this usual product a good buy on its last day seen (today or yesterday)?
   * On offer, or below every price of the earlier days (two days of history at least).
   */
  private dealOf(id: string, today: string): Deal | undefined {
    const all = this.byProduct.get(id);
    const last = all?.at(-1);
    if (!all || !last || last.date < daysBefore(today, 1)) return undefined;
    // The day's last observation, per day, in order.
    const perDay = new Map<string, PriceObservation>();
    for (const o of all) perDay.set(o.date, o);
    const days = [...perDay.values()];
    const earlier = days.filter((o) => o.date < last.date).map((o) => o.price);
    const isLow = (o: PriceObservation, before: number[]) => before.length >= 2 && o.price < Math.min(...before) - 0.005;
    let reason: Deal["reason"] | undefined;
    if (last.promo) reason = "promo";
    else if (isLow(last, earlier)) reason = "prix_bas";
    if (!reason) return undefined;
    // Walk back over the days the same deal held.
    let since = last.date;
    for (let i = days.length - 2; i >= 0; i--) {
      const o = days[i];
      const held = reason === "promo" ? o.promo : isLow(o, days.slice(0, i).map((x) => x.price)) && o.price <= last.price + 0.005;
      if (!held) break;
      since = o.date;
    }
    const deal: Deal = { reason, since };
    if (last.offer) deal.offer = last.offer;
    if (last.promoPrice !== undefined) deal.promoPrice = last.promoPrice;
    if (reason === "prix_bas") deal.prevMin = Math.min(...earlier);
    return deal;
  }

  private append(file: string, lines: string[]): void {
    if (lines.length === 0 || this.writeFailed) return;
    try {
      mkdirSync(dirname(file), { recursive: true });
      appendFileSync(file, lines.join("\n") + "\n", "utf8");
    } catch (err) {
      // Keep serving from memory; say it once.
      this.writeFailed = true;
      console.error("mcp-leclerc-drive: historique non écrit :", err instanceof Error ? err.message : err);
    }
  }

  private remember(o: PriceObservation): void {
    const list = this.byProduct.get(o.productId) ?? [];
    list.push(o);
    this.byProduct.set(o.productId, list);
    if (o.inCart) this.inCartIds.add(o.productId);
  }

  /** Note products seen in a search, the offers or the cart: one line per product and day, again if the price moved. */
  recordProducts(products: Product[], inCart = false): void {
    const day = localDay(this.now());
    const lines: string[] = [];
    for (const p of products) {
      const o = observationOf(p, day, inCart);
      if (!o) continue;
      const last = this.byProduct.get(o.productId)?.at(-1);
      const same =
        last && last.date === day && last.price === o.price && last.promo === o.promo && (!inCart || last.inCart);
      if (same) continue;
      this.remember(o);
      lines.push(JSON.stringify(o));
    }
    this.append(this.file, lines);
  }

  /** The cart as just read. */
  recordCart(cart: Cart): void {
    const at = this.now();
    this.storeId = cart.storeId;
    this.cart = {
      at: at.toISOString(),
      total: round2(cart.total),
      itemCount: cart.itemCount,
      lines: cart.items.length,
      items: cart.items.map((i) => ({
        id: i.product.id,
        label: i.product.label,
        quantity: i.quantity,
        price: round2(i.product.price),
        lineTotal: round2(i.lineTotal),
        available: i.product.available,
      })),
    };
    this.noteDailyCart(at, this.cart.total, this.cart.itemCount);
    this.recordProducts(
      cart.items.map((i) => i.product),
      true,
    );
  }

  /** A cart change: its line and the totals Leclerc confirmed. */
  recordChange(change: CartChange): void {
    if (!this.cart) return; // the cart was never read: nothing to update from
    const at = this.now();
    const items = this.cart.items.filter((i) => i.id !== change.productId);
    if (change.line && change.quantity > 0) {
      const p = change.line.product;
      items.push({
        id: p.id,
        label: p.label,
        quantity: change.quantity,
        price: round2(p.price),
        lineTotal: round2(change.line.lineTotal),
        available: p.available,
      });
      this.recordProducts([p], true);
    }
    const total = change.cartTotal ?? round2(items.reduce((s, i) => s + i.lineTotal, 0));
    const itemCount = change.cartItemCount ?? items.reduce((s, i) => s + i.quantity, 0);
    this.cart = { at: at.toISOString(), total: round2(total), itemCount, lines: items.length, items };
    this.noteDailyCart(at, this.cart.total, itemCount);
  }

  private noteDailyCart(at: Date, total: number, itemCount: number): void {
    // The last reading of the day: the cart as it was left (and, most likely, ordered).
    const date = localDay(at);
    const prev = this.dailyCarts.get(date);
    if (prev && prev.total === total && prev.itemCount === itemCount) return;
    this.dailyCarts.set(date, { total, itemCount });
    this.append(this.cartsFile, [JSON.stringify({ date, total, itemCount })]);
  }

  recordSuccess(loggedIn: boolean | undefined): void {
    this.lastOk = this.now().toISOString();
    if (loggedIn !== undefined) this.loggedIn = loggedIn;
  }

  recordError(err: unknown, blocking: boolean): void {
    const message = (err instanceof Error ? err.message : String(err)).slice(0, 300);
    this.lastError = { at: this.now().toISOString(), message, blocking };
  }

  snapshot(version: string, usualIds: Iterable<string> = []): StatusSnapshot {
    const today = localDay(this.now());
    const since = daysBefore(today, HISTORY_DAYS);
    const since30 = daysBefore(today, 30);
    const deals = new Map<string, Deal>();
    for (const id of this.leclercUsualIds) {
      const d = this.dealOf(id, today);
      if (d) deals.set(id, d);
    }
    const tracked = new Set<string>([...this.inCartIds, ...usualIds, ...deals.keys()]);
    const products: TrackedProduct[] = [];
    for (const id of tracked) {
      const all = this.byProduct.get(id);
      if (!all || all.length === 0) continue;
      const recent = all.filter((o) => o.date >= since);
      if (recent.length === 0) continue;
      const last = recent[recent.length - 1];
      // One point per day: the day's last price.
      const perDay = new Map<string, number>();
      for (const o of recent) perDay.set(o.date, o.price);
      const prices = [...perDay.values()];
      const ref = recent.find((o) => o.date >= since30) ?? last;
      products.push({
        id,
        label: last.label,
        price: last.price,
        unitPrice: last.unitPrice,
        unit: last.unit,
        promo: last.promo,
        lastSeen: last.date,
        firstSeen: recent[0].date,
        firstPrice: recent[0].price,
        min: Math.min(...prices),
        max: Math.max(...prices),
        change30d: round2(last.price - ref.price),
        history: [...perDay.entries()],
        ...(this.leclercUsualIds.has(id) ? { usual: true } : {}),
        ...(deals.has(id) ? { deal: deals.get(id) } : {}),
      });
    }
    products.sort(
      (a, b) =>
        Number(Boolean(b.deal)) - Number(Boolean(a.deal)) ||
        b.lastSeen.localeCompare(a.lastSeen) ||
        a.label.localeCompare(b.label, "fr"),
    );
    return {
      version,
      generated: this.now().toISOString(),
      storeId: this.storeId,
      session: { loggedIn: this.loggedIn, lastOk: this.lastOk, lastError: this.lastError },
      cart: this.cart && {
        ...this.cart,
        items: this.cart.items.map((i) => {
          // The price when the line went in: the day's first cart reading, else the last one before.
          const seen = (this.byProduct.get(i.id) ?? []).filter((o) => o.inCart);
          const day = localDay(new Date(this.cart!.at));
          const first = seen.find((o) => o.date === day) ?? seen.filter((o) => o.date < day).at(-1);
          return first ? { ...i, addedPrice: first.price } : i;
        }),
      },
      dailyCarts: [...this.dailyCarts.entries()]
        .filter(([d]) => d >= since)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([date, v]) => ({ date, ...v })),
      products: products.slice(0, MAX_TRACKED),
    };
  }
}
