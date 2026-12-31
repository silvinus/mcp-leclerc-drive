/**
 * ChromeSession — runs HTTP requests inside a real Chrome via the Chrome
 * DevTools Protocol (CDP), so they carry a genuine browser fingerprint and
 * execute DataDome's JS challenge. This is what lets the tool survive DataDome's
 * "active" mode, which blocks headless clients and cookie-replay (HTTP 403)
 * while letting a real browser through.
 *
 * How it works:
 *  - launches the user's installed Chrome with a *persistent, dedicated* profile
 *    and a debug port, and NO automation flags (navigator.webdriver stays false);
 *  - connects over CDP with Node's built-in WebSocket — no external dependency;
 *  - `fetch()` navigates a page to the right origin (once, then reused) and runs
 *    `window.fetch` in that page's context via Runtime.evaluate. Cookies, TLS
 *    fingerprint and the solved DataDome challenge all come for free.
 *
 * The user logs into Leclerc Drive once in the window; the persistent profile
 * keeps the session across restarts.
 */

import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { homedir, platform } from "node:os";

import { assertNotMainProfile, foreignChromeReason, lockedPid, pidAlive, writeLock } from "./chrome-profile.js";
import { BlockingError, navigationError } from "./errors.js";
import { ALLOWED_HOST_SOURCES, assertAllowedUrl } from "./hosts.js";

export interface PageResponse {
  /** URL of the page the fetch ran from (where navigation actually landed). */
  pageUrl: string;
  status: number;
  ok: boolean;
  statusText: string;
  text(): string;
  json(): unknown;
}

/**
 * The page a fetch must run from. `accept` decides whether the page the tab is
 * already on (or has just landed on, after redirects) will do; by default, any
 * page on `url`'s origin.
 */
export interface PageTarget {
  url: string;
  accept?: (landed: URL) => boolean;
  /** Appended to the error when the tab lands somewhere `accept` refuses. */
  mismatchHint?: string;
}

export interface ChromeOptions {
  /** Path to the Chrome binary; auto-detected per-OS when omitted. */
  chromePath?: string;
  /** Persistent user-data-dir so the Leclerc login survives restarts. */
  profileDir: string;
  /** Remote debugging port. */
  port: number;
  /** Headless is detectable by DataDome — default false (a window opens). */
  headless: boolean;
  /** Pause after each navigation so DataDome's JS challenge can resolve, in ms. */
  settleMs?: number;
  /** Extra flags, already validated (config.ts parseChromeArgs), e.g. the egress proxy. */
  extraArgs?: string[];
  /** Quit Chrome after this long without a request, in ms, to free its memory; 0 or unset: never. */
  idleCloseMs?: number;
  /** Someone is using the window right now (see viewer.ts): not a time to quit it. */
  inUse?: () => boolean;
}

const DEFAULT_CHROME: Record<string, string> = {
  darwin: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  linux: "google-chrome",
  win32: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
};

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Longest wait for any CDP command. */
const CDP_TIMEOUT_MS = 60_000;
/** Longest wait for an in-page fetch, aborted in the page itself (below the CDP timeout). */
const FETCH_TIMEOUT_MS = 45_000;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/** Longest wait for a Chrome this server started to answer on its debug port. */
const LAUNCH_TIMEOUT_MS = 60_000;
/** Longest wait for Chrome to quit by itself (it writes its cookies on the way out), then after a SIGTERM. */
const QUIT_TIMEOUT_MS = 20_000;
const TERM_TIMEOUT_MS = 10_000;
/** Opening the working tab: attempts, and the timeout of each endpoint call. */
const TAB_ATTEMPTS = 5;
const TAB_TIMEOUT_MS = 10_000;

/** Short-timeout JSON GET/PUT to Chrome's local debug HTTP endpoint. */
async function tryJson(url: string, method = "GET", timeoutMs = 2000): Promise<Any> {
  try {
    const r = await fetch(url, { method, signal: AbortSignal.timeout(timeoutMs) });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}

/** An in-page fetch that threw (network error, CORS, cross-origin redirect…). */
export class BrowserFetchError extends Error {
  /** Chrome's opaque "TypeError: Failed to fetch": CORS, a cross-origin redirect, the network. */
  readonly failedToFetch: boolean;
  /** The tab was no longer on the page it was left on (navigated by itself or by someone). */
  readonly staleTab: boolean;

  constructor(detail: string, staleTab = false) {
    super(`Requête via le navigateur échouée: ${detail}`);
    this.name = "BrowserFetchError";
    this.failedToFetch = /Failed to fetch/i.test(detail);
    this.staleTab = staleTab;
  }
}

/** `/devtools/browser/<id>` or `/devtools/page/<id>` from a debugger URL Chrome reported. */
function devtoolsPath(wsUrl: unknown, kind: "browser" | "page"): string | null {
  const u = typeof wsUrl === "string" ? parseUrl(wsUrl) : null;
  const re = kind === "browser" ? /^\/devtools\/browser\/[A-Za-z0-9-]+$/ : /^\/devtools\/page\/[A-Za-z0-9-]+$/;
  return u && re.test(u.pathname) ? u.pathname : null;
}

function parseUrl(u: string): URL | null {
  try {
    return new URL(u);
  } catch {
    return null;
  }
}

export class ChromeSession {
  private ws?: Any;
  private msgId = 0;
  private readonly pending = new Map<number, { res: (m: Any) => void; rej: (e: Error) => void }>();
  private eventWaiters: Array<{ method: string; res: () => void }> = [];
  /** Where the tab actually is, read from the page after each navigation. */
  private landedUrl = "";
  private launching?: Promise<void>;
  /** The tab this session opened and works in. */
  private targetId?: string;
  /** Requests under way: Chrome is never quit under them. */
  private active = 0;
  private idleTimer?: NodeJS.Timeout;
  /** Chrome is on its way out: the next request waits, then starts a new one. */
  private quitting?: Promise<void>;

  constructor(private readonly opts: ChromeOptions) {}

  private chromeBinary(): string {
    return this.opts.chromePath || DEFAULT_CHROME[platform()] || "google-chrome";
  }

  private async ensureLaunched(): Promise<void> {
    await this.quitting?.catch(() => undefined); // still running: used as it is
    if (this.ws && this.ws.readyState === 1) return;
    if (!this.launching) {
      this.launching = this.launch().finally(() => {
        this.launching = undefined;
      });
    }
    return this.launching;
  }

  /**
   * Start Chrome on the profile and wait for its debug port. Tried twice: the
   * server may be alone (a planned shop), and a slow start is left no half-open
   * Chrome behind that would block every later one.
   */
  private async startChrome(base: string): Promise<Any> {
    const { port, profileDir } = this.opts;
    mkdirSync(profileDir, { recursive: true });
    const args = [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profileDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      ...(this.opts.extraArgs ?? []),
      // Chrome is closed between uses: keep the cookies that otherwise last
      // only as long as the browser runs, as its "continue where you left
      // off" setting does. The tabs it brings back are closed in launch().
      ...(this.opts.idleCloseMs ? ["--restore-last-session"] : []),
      "about:blank",
    ];
    if (this.opts.headless) args.unshift("--headless=new");
    let spawnError: Error | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      const child = spawn(this.chromeBinary(), args, { detached: true, stdio: "ignore" });
      child.on("error", (err) => (spawnError = err));
      child.unref();
      // A first start on a slow machine (Raspberry Pi) can take well over 20 s.
      const deadline = Date.now() + LAUNCH_TIMEOUT_MS;
      let version: Any;
      while (!version && !spawnError && child.exitCode === null && Date.now() < deadline) {
        await delay(500);
        version = await tryJson(`${base}/json/version`, "GET", 5000);
      }
      const browserPath = devtoolsPath(version?.webSocketDebuggerUrl, "browser");
      if (version && browserPath && child.pid && child.exitCode === null) {
        writeLock(profileDir, child.pid, port, browserPath);
        return version;
      }
      // exitCode set: this Chrome handed over to one already running on the
      // profile (opened without the server) and quit; what answers is not ours.
      if (spawnError || !child.pid || child.exitCode !== null) break;
      child.kill();
      if (!(await this.gone(child.pid, TERM_TIMEOUT_MS))) child.kill("SIGKILL");
    }
    throw new BlockingError(
      `Chrome ne démarre pas sur le port ${port}. Vérifie que Google Chrome est installé (ou ` +
        `définis LECLERC_CHROME_PATH), et qu'aucune fenêtre n'est déjà ouverte sur le profil ` +
        `${profileDir} sans le serveur.` +
        (spawnError ? ` (${spawnError.message})` : ""),
    );
  }

  private async launch(): Promise<void> {
    const { port, profileDir } = this.opts;
    const base = `http://127.0.0.1:${port}`;
    assertNotMainProfile(profileDir, platform(), homedir(), process.env);

    // Reuse a debug Chrome on this port only if this server started it, on
    // this profile (see chrome-profile.ts). Anything else is left alone.
    let version = await tryJson(`${base}/json/version`);
    let launched = false;
    if (version) {
      const reason = foreignChromeReason(profileDir, port, devtoolsPath(version.webSocketDebuggerUrl, "browser"));
      if (reason) {
        throw new BlockingError(
          `Un programme écoute déjà sur 127.0.0.1:${port}, mais ce n'est pas le Chrome lancé par ` +
            `mcp-leclerc-drive (${reason}). Par sécurité, le serveur ne s'y connecte pas. Ferme-le, ` +
            `ou choisis un autre port avec LECLERC_CHROME_PORT.`,
        );
      }
    } else {
      version = await this.startChrome(base);
      launched = true;
    }

    // The server works in its own tab, never in one the user is using: the
    // blank tab of a Chrome it just started, or a new one.
    // A Chrome that just started may answer /json/version before its tab is
    // ready: retried, with a longer timeout than the other endpoint calls.
    let page: Any;
    for (let attempt = 0; attempt < TAB_ATTEMPTS && !devtoolsPath(page?.webSocketDebuggerUrl, "page"); attempt++) {
      if (attempt > 0) await delay(1000);
      page = undefined;
      if (launched) {
        const targets: Any[] = (await tryJson(`${base}/json/list`, "GET", TAB_TIMEOUT_MS)) || [];
        page = targets.find((t) => t.type === "page" && t.url === "about:blank");
        // Tabs of the previous run (--restore-last-session): nobody is using them.
        for (const t of page ? targets : []) {
          if (t.type === "page" && t.id !== page.id && /^[A-Za-z0-9-]+$/.test(String(t.id))) {
            await this.closeTab(t.id);
          }
        }
      }
      if (!page) page = await tryJson(`${base}/json/new?about:blank`, "PUT", TAB_TIMEOUT_MS);
    }
    const pagePath = devtoolsPath(page?.webSocketDebuggerUrl, "page");
    if (!pagePath) {
      throw new BlockingError("Impossible d'ouvrir un onglet CDP dans Chrome.");
    }
    this.targetId = typeof page.id === "string" ? page.id : undefined;

    // Built from our own host and port, whatever the endpoint answered.
    const WS: Any = (globalThis as Any).WebSocket;
    const ws = new WS(`ws://127.0.0.1:${port}${pagePath}`);
    await new Promise<void>((res, rej) => {
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {
          /* ignore */
        }
        rej(new BlockingError("Connexion CDP à Chrome trop longue."));
      }, 10_000);
      ws.onopen = () => {
        clearTimeout(timer);
        res();
      };
      ws.onerror = () => {
        clearTimeout(timer);
        rej(new BlockingError("Connexion CDP échouée."));
      };
    });
    this.attach(ws);
    await this.cdp("Page.enable");
    this.landedUrl = page.url || "";
  }

  /** Run `body` with Chrome kept open, then start counting idle time again. */
  private async busy<T>(body: () => Promise<T>): Promise<T> {
    this.active++;
    clearTimeout(this.idleTimer);
    try {
      return await body();
    } finally {
      this.active--;
      this.armIdleClose();
    }
  }

  private armIdleClose(): void {
    const ms = this.opts.idleCloseMs;
    if (!ms || this.active > 0) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.active > 0) return; // that request arms it again
      if (this.opts.inUse?.()) return this.armIdleClose();
      void this.quit().catch((err) => {
        console.error("mcp-leclerc-drive: Chrome pas fermé :", err instanceof Error ? err.message : err);
      });
    }, ms);
    this.idleTimer.unref();
  }

  /**
   * Quit the Chrome this server started, the clean way: it saves its cookies,
   * so the Leclerc login is there when the next request starts it again. A
   * Chrome that is not ours is left alone.
   */
  quit(): Promise<void> {
    this.quitting ??= this.quitChrome().finally(() => {
      this.quitting = undefined;
    });
    return this.quitting;
  }

  private async quitChrome(): Promise<void> {
    const { port, profileDir } = this.opts;
    const version = await tryJson(`http://127.0.0.1:${port}/json/version`, "GET", TAB_TIMEOUT_MS);
    const path = devtoolsPath(version?.webSocketDebuggerUrl, "browser");
    if (!version || foreignChromeReason(profileDir, port, path)) return;
    const pid = lockedPid(profileDir);
    if (pid === null) return;
    // Left blank, so the tab Chrome brings back next time loads nothing.
    if (this.ws?.readyState === 1) {
      await this.cdp("Page.navigate", { url: "about:blank" }, TAB_TIMEOUT_MS).catch(() => undefined);
    }
    // From here the connection is over, whenever the socket notices.
    this.ws = undefined;
    this.landedUrl = "";
    await this.sendBrowserClose(`ws://127.0.0.1:${port}${path}`);
    if (!(await this.gone(pid, QUIT_TIMEOUT_MS))) {
      process.kill(pid, "SIGTERM"); // Chrome also saves its profile on SIGTERM
      if (!(await this.gone(pid, TERM_TIMEOUT_MS))) throw new Error(`le processus ${pid} ne s'arrête pas`);
    }
    this.targetId = undefined;
    console.error("mcp-leclerc-drive: Chrome fermé (inactif), il se rouvrira à la prochaine requête");
  }

  /** Ask the browser itself (not a tab) to close. Best effort: the caller checks the process. */
  private sendBrowserClose(url: string): Promise<void> {
    return new Promise<void>((res) => {
      const WS: Any = (globalThis as Any).WebSocket;
      const ws = new WS(url);
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {
          /* ignore */
        }
        res();
      }, 10_000);
      ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Browser.close" }));
      ws.onclose = ws.onerror = () => {
        clearTimeout(timer);
        res();
      };
    });
  }

  private async gone(pid: number, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (pidAlive(pid)) {
      if (Date.now() >= deadline) return false;
      await delay(200);
    }
    return true;
  }

  /** Open Chrome on `page` for the person looking at the window; nothing to do when it is already open. */
  show(page: PageTarget): Promise<void> {
    return this.busy(async () => {
      if (!this.quitting && this.ws && this.ws.readyState === 1) return;
      await this.ensureLaunched();
      await this.ensurePage(page);
    });
  }

  /** Route a connected CDP socket's messages, and fail everything in flight if it drops. */
  private attach(ws: Any): void {
    ws.onmessage = (e: Any) => {
      const m = JSON.parse(String(e.data));
      const waiter = m.id ? this.pending.get(m.id) : undefined;
      if (waiter) {
        this.pending.delete(m.id);
        if (m.error) waiter.rej(new Error(`Chrome a refusé la commande : ${m.error.message ?? "erreur CDP"}`));
        else waiter.res(m);
      } else if (m.method) {
        this.eventWaiters = this.eventWaiters.filter((w) => {
          if (w.method === m.method) {
            w.res();
            return false;
          }
          return true;
        });
      }
    };
    // The window was closed, Chrome quit or crashed: fail what is in flight and
    // start over (relaunch, re-navigate) on the next request.
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = undefined;
      this.landedUrl = "";
      const lost = new BlockingError(
        "La connexion à Chrome a été perdue (fenêtre fermée ?). Réessaie : le serveur relancera Chrome.",
      );
      for (const w of this.pending.values()) w.rej(lost);
      this.pending.clear();
    };
    this.ws = ws;
  }

  /** Send one CDP command; rejects on a CDP error, a lost connection or a timeout. */
  private cdp(method: string, params: Any = {}, timeoutMs = CDP_TIMEOUT_MS): Promise<Any> {
    const ws = this.ws;
    if (!ws || ws.readyState !== 1) {
      return Promise.reject(new BlockingError("Chrome n'est pas connecté. Réessaie : le serveur le relancera."));
    }
    const id = ++this.msgId;
    return new Promise((res, rej) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rej(new BlockingError(`Chrome ne répond pas (${method}, ${timeoutMs / 1000} s).`));
      }, timeoutMs);
      this.pending.set(id, {
        res: (m) => {
          clearTimeout(timer);
          res(m);
        },
        rej: (e) => {
          clearTimeout(timer);
          rej(e);
        },
      });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  private waitEvent(method: string, timeoutMs = 20000): Promise<void> {
    return new Promise<void>((res) => {
      const w = { method, res: () => res() };
      this.eventWaiters.push(w);
      setTimeout(() => {
        this.eventWaiters = this.eventWaiters.filter((x) => x !== w);
        res();
      }, timeoutMs);
    });
  }

  /**
   * Make sure the tab sits on a page `target` accepts, navigating to
   * `target.url` if needed. The page's real URL is read back after the
   * navigation: hosts may redirect (e.g. a generic fd1-courses host 302s to the
   * store's own shard), and fetches must stay same-origin with where the page
   * landed, not with where it was sent.
   */
  private async ensurePage(target: PageTarget): Promise<URL> {
    const targetOrigin = assertAllowedUrl(target.url).origin;
    const accept = target.accept ?? ((landed: URL) => landed.origin === targetOrigin);
    const current = parseUrl(this.landedUrl);
    if (current && accept(current)) return current;

    const loaded = this.waitEvent("Page.loadEventFired");
    const nav = await this.cdp("Page.navigate", { url: target.url });
    if (nav.result?.errorText) {
      throw navigationError(target.url, nav.result.errorText);
    }
    await loaded;
    await delay(this.opts.settleMs ?? 1800); // let the DataDome JS challenge resolve
    this.landedUrl = await this.locationHref();

    const landed = parseUrl(this.landedUrl);
    if (landed) {
      try {
        assertAllowedUrl(landed);
      } catch {
        this.landedUrl = "";
        throw new BlockingError(
          `La page a été redirigée hors de Leclerc Drive (${landed.host}) : le serveur s'arrête là.`,
        );
      }
    }
    if (!landed || !accept(landed)) {
      throw new BlockingError(
        `La page Leclerc Drive a atterri sur ${landed ? landed.origin + landed.pathname : "une page vide"} ` +
          `au lieu de ${target.url}.` +
          (target.mismatchHint ? ` ${target.mismatchHint}` : ""),
      );
    }
    return landed;
  }

  /** Forget where the tab is, so the next fetch navigates again. */
  invalidatePage(): void {
    this.landedUrl = "";
  }

  /** The tab's real URL, as the page itself reports it. */
  private async locationHref(): Promise<string> {
    const r = await this.cdp("Runtime.evaluate", {
      expression: "location.href",
      returnByValue: true,
    });
    return String(r.result?.result?.value ?? "");
  }

  /**
   * Run `fetch(url, opts)` inside a page `page` accepts. `url` may be relative:
   * it is resolved against the page the tab actually landed on, so a redirect to
   * another shard keeps requests same-origin. The page's cookies, UA and solved
   * DataDome challenge apply automatically, so do NOT set Cookie/User-Agent in
   * `opts.headers`.
   */
  fetch(
    page: PageTarget,
    url: string,
    opts: { method?: string; headers?: Record<string, string>; body?: string } = {},
  ): Promise<PageResponse> {
    return this.busy(() => this.fetchInPage(page, url, opts));
  }

  private async fetchInPage(
    page: PageTarget,
    url: string,
    opts: { method?: string; headers?: Record<string, string>; body?: string },
  ): Promise<PageResponse> {
    await this.ensureLaunched();
    const landed = await this.ensurePage(page);

    const args = {
      url: assertAllowedUrl(new URL(url, landed)).href,
      origin: landed.origin,
      allowed: ALLOWED_HOST_SOURCES,
      init: {
        method: opts.method || "GET",
        headers: opts.headers || {},
        body: opts.body,
        credentials: "include",
      },
    };
    // Runs in the page. It first checks the tab is still where the server left
    // it (page scripts, a session expiry or a person may have moved it), and
    // refuses a response that a redirect brought from outside the allowlist.
    const expression = `(async () => {
      const a = ${JSON.stringify(args)};
      if (location.origin !== a.origin) return { stale: location.origin };
      try {
        a.init.signal = AbortSignal.timeout(${FETCH_TIMEOUT_MS});
        const r = await fetch(a.url, a.init);
        const host = new URL(r.url || a.url).hostname;
        if (!a.allowed.some((s) => new RegExp(s).test(host))) return { error: "redirection hors liste : " + host };
        const t = await r.text();
        return { status: r.status, ok: r.ok, statusText: r.statusText, body: t };
      } catch (e) { return { error: String(e) }; }
    })()`;

    const r = await this.cdp("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    const v = r.result?.result?.value;
    if (v?.stale !== undefined) {
      this.landedUrl = "";
      throw new BrowserFetchError(`l'onglet a quitté la page attendue (${String(v.stale)})`, true);
    }
    if (!v || v.error) {
      const detail = v?.error || r.result?.exceptionDetails?.text || "erreur inconnue";
      throw new BrowserFetchError(String(detail));
    }
    return {
      pageUrl: landed.href,
      status: v.status,
      ok: v.ok,
      statusText: v.statusText,
      text: () => v.body,
      json: () => JSON.parse(v.body),
    };
  }

  /**
   * Where Chrome stands, for the user, without starting it or touching the
   * network beyond 127.0.0.1: connected, open and ours, someone else's, or
   * not started yet.
   */
  async status(): Promise<string> {
    const { port, profileDir } = this.opts;
    if (this.ws && this.ws.readyState === 1) {
      return `Chrome : connecté (127.0.0.1:${port}, profil ${profileDir}).`;
    }
    const version = await tryJson(`http://127.0.0.1:${port}/json/version`);
    if (!version) {
      return `Chrome : pas ouvert. Il s'ouvrira à la prochaine recherche (profil ${profileDir}).`;
    }
    const reason = foreignChromeReason(profileDir, port, devtoolsPath(version.webSocketDebuggerUrl, "browser"));
    return reason
      ? `Chrome : le port ${port} est pris par un autre programme (${reason}) ; le serveur ne s'y connectera pas.`
      : `Chrome : ouvert par le serveur (127.0.0.1:${port}), connexion à la prochaine requête.`;
  }

  /** The running Chrome's product and version ("Chrome/154.0.0.0"), when one answers on the port. */
  async chromeVersion(): Promise<string | undefined> {
    const version = await tryJson(`http://127.0.0.1:${this.opts.port}/json/version`);
    return typeof version?.Browser === "string" ? version.Browser : undefined;
  }

  /** Chrome answers this endpoint in plain text, not JSON. */
  private async closeTab(id: string): Promise<void> {
    await tryJson(`http://127.0.0.1:${this.opts.port}/json/close/${id}`);
  }

  /** Close this session's tab and connection; Chrome and its login stay. */
  async close(): Promise<void> {
    clearTimeout(this.idleTimer);
    const id = this.targetId;
    this.targetId = undefined;
    try {
      this.ws?.close();
    } catch {
      /* ignore */
    }
    if (id && /^[A-Za-z0-9-]+$/.test(id)) await this.closeTab(id);
  }
}
