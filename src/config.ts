/**
 * Runtime configuration, sourced from environment variables.
 *
 * Auth model (v0.3): requests run inside a real Chrome driven over CDP
 * (see src/browser.ts). Chrome opens with a persistent, dedicated profile; the
 * user logs into Leclerc Drive once in that window and the session persists.
 * This is what survives DataDome's active mode (which blocks headless /
 * cookie-replay clients). No cookies are read or stored.
 */

import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { isStoreId, parseStoreHost } from "./hosts.js";

export interface LeclercConfig {
  /** Default store id, e.g. "053701". Overridden at runtime by set_store. */
  storeId: string;
  /** Default backend host, e.g. "fd9-courses.leclercdrive.fr". */
  host: string;
  /** True when no LECLERC_STORE_ID was given: storeId is only a placeholder, not the user's drive. */
  storeIsPlaceholder?: boolean;

  // --- Chrome / CDP ---
  /** Path to the Chrome binary; auto-detected per-OS when empty. */
  chromePath: string | undefined;
  /** Persistent Chrome profile dir (keeps the Leclerc login across restarts). */
  chromeProfileDir: string;
  /** CDP remote debugging port. */
  chromePort: number;
  /** Headless is detectable by DataDome — default false (a window opens). */
  headless: boolean;
  /** Extra Chrome flags (LECLERC_CHROME_ARGS), e.g. the egress proxy in the HA add-on. */
  chromeArgs?: string[];

  /** Quit Chrome after this many minutes without a request (LECLERC_IDLE_CLOSE_MIN); 0 = never. */
  idleCloseMin?: number;
  /** Local VNC port showing the Chrome window (LECLERC_VNC_PORT, set by the add-on). */
  vncPort?: number;

  /** Price journal for the dashboard (LECLERC_PRICE_LOG); default ~/.mcp-leclerc-drive/prix.jsonl. */
  priceLogFile?: string;
  /** Daily read of the account's usual products, "HH:MM" (LECLERC_WATCH_USUALS; HTTP mode only). */
  watchUsualsAt?: string;
  /** Daily read of the cart, "HH:MM" (LECLERC_WATCH_CART; HTTP mode only). */
  watchCartAt?: string;

  // --- Transport ---
  /** Serve MCP over HTTP instead of stdio (MCP_HTTP_PORT); undefined = stdio. */
  http?: HttpConfig;

  // --- Anti-strike (DataDome) throttling ---
  /** Minimum delay between two requests, in ms. */
  minIntervalMs: number;
  /** Extra random jitter added between requests, in ms. */
  jitterMs: number;
  /** Retries on a 403/429 before giving up. */
  maxRetries: number;
  /** Base backoff for retries, in ms (doubles each attempt). */
  backoffBaseMs: number;
}

export interface HttpConfig {
  /** Address to listen on (MCP_HTTP_HOST, default 127.0.0.1). */
  host: string;
  port: number;
  /** Bearer token every request must carry (MCP_TOKEN, 32+ characters). */
  token: string;
  /**
   * Bearer token for GET /status, the read-only dashboard snapshot
   * (MCP_STATUS_TOKEN, 32+ characters, not the MCP token). Unset: no /status.
   */
  statusToken?: string;
}

/** Flags that would hand the debug port or the profile to someone else: never from the environment. */
const FORBIDDEN_CHROME_FLAGS = [
  "--remote-debugging-port",
  "--remote-debugging-address",
  "--remote-debugging-pipe",
  "--remote-allow-origins",
  "--user-data-dir",
  "--headless",
  "--load-extension",
];

/** LECLERC_CHROME_ARGS: whitespace-separated `--flag` or `--flag=value` items. */
export function parseChromeArgs(raw: string | undefined): string[] {
  const args = (raw ?? "").split(/\s+/).filter(Boolean);
  for (const a of args) {
    if (!/^--[a-z0-9-]+(=\S+)?$/i.test(a)) {
      throw new Error(`LECLERC_CHROME_ARGS : « ${a} » n'est pas un drapeau --nom ou --nom=valeur.`);
    }
    const name = a.split("=")[0].toLowerCase();
    if (FORBIDDEN_CHROME_FLAGS.includes(name)) {
      throw new Error(`LECLERC_CHROME_ARGS : ${name} est géré par le serveur et ne peut pas être fourni.`);
    }
  }
  return args;
}

function httpConfig(): HttpConfig | undefined {
  const rawPort = process.env.MCP_HTTP_PORT?.trim();
  if (!rawPort) return undefined;
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error(`MCP_HTTP_PORT invalide : ${rawPort} (attendu : 1024 à 65535).`);
  }
  const token = process.env.MCP_TOKEN?.trim() ?? "";
  if (token.length < 32) {
    throw new Error("MCP_TOKEN manquant ou trop court (32 caractères au moins) : le mode HTTP exige un jeton.");
  }
  const statusToken = process.env.MCP_STATUS_TOKEN?.trim() || undefined;
  if (statusToken !== undefined) {
    if (statusToken.length < 32) {
      throw new Error("MCP_STATUS_TOKEN trop court (32 caractères au moins).");
    }
    if (statusToken === token) {
      throw new Error("MCP_STATUS_TOKEN doit être différent de MCP_TOKEN : il ne donne qu'une lecture.");
    }
  }
  return { host: process.env.MCP_HTTP_HOST?.trim() || "127.0.0.1", port, token, statusToken };
}

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function boolEnv(name: string, fallback: boolean): boolean {
  const raw = process.env[name]?.trim().toLowerCase();
  if (!raw) return fallback;
  return raw === "1" || raw === "true" || raw === "yes";
}

const DEFAULT_STORE_ID = "053701";
const DEFAULT_HOST = "fd9-courses.leclercdrive.fr";

/** Default debug port: not Chrome's usual 9222, which other tools tend to use. */
const DEFAULT_CHROME_PORT = 9333;

/** Read and validate the configuration. Throws on a value that must not be used. */
export function loadConfig(): LeclercConfig {
  const storeId = process.env.LECLERC_STORE_ID?.trim() || DEFAULT_STORE_ID;
  if (!isStoreId(storeId)) {
    throw new Error(`LECLERC_STORE_ID invalide : « ${storeId} » (attendu : des chiffres, ex. 053701).`);
  }
  const rawHost = process.env.LECLERC_HOST?.trim();
  const port = intEnv("LECLERC_CHROME_PORT", DEFAULT_CHROME_PORT);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error(`LECLERC_CHROME_PORT invalide : ${port} (attendu : 1024 à 65535).`);
  }
  return {
    storeId,
    storeIsPlaceholder: !process.env.LECLERC_STORE_ID?.trim(),
    host: rawHost ? parseStoreHost(rawHost) : DEFAULT_HOST,
    chromePath: process.env.LECLERC_CHROME_PATH?.trim() || undefined,
    chromeProfileDir: resolve(
      process.env.LECLERC_CHROME_PROFILE_DIR?.trim() || join(homedir(), ".mcp-leclerc-drive", "chrome"),
    ),
    chromePort: port,
    headless: boolEnv("LECLERC_HEADLESS", false),
    chromeArgs: parseChromeArgs(process.env.LECLERC_CHROME_ARGS),
    idleCloseMin: intEnv("LECLERC_IDLE_CLOSE_MIN", 0),
    vncPort: intEnv("LECLERC_VNC_PORT", 0) || undefined,
    priceLogFile: process.env.LECLERC_PRICE_LOG?.trim() ? resolve(process.env.LECLERC_PRICE_LOG.trim()) : undefined,
    http: httpConfig(),
    watchUsualsAt: clockEnv("LECLERC_WATCH_USUALS"),
    watchCartAt: clockEnv("LECLERC_WATCH_CART"),
    minIntervalMs: intEnv("LECLERC_MIN_INTERVAL_MS", 1000),
    jitterMs: intEnv("LECLERC_JITTER_MS", 400),
    maxRetries: intEnv("LECLERC_MAX_RETRIES", 3),
    backoffBaseMs: intEnv("LECLERC_BACKOFF_BASE_MS", 1500),
  };
}

/** An optional time of day, "HH:MM"; empty → undefined. */
function clockEnv(name: string): string | undefined {
  const v = process.env[name]?.trim();
  if (!v) return undefined;
  if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(v)) throw new Error(`${name} invalide : « ${v} » (attendu : HH:MM, ex. 08:30).`);
  return v;
}

/** Store path segment used by the backend (no cosmetic slug). */
export function storePath(storeId: string, noPR: string = storeId): string {
  // Leclerc store URLs embed the delivery point + retrieval point plus a slug,
  // e.g. /magasin-053701-053701-La-Ville-aux-Dames/. The slug is cosmetic; the
  // backend keys off the ids. For drives the two ids are equal; for piéton
  // relays they differ (noPL-noPR).
  return `magasin-${storeId}-${noPR}`;
}
