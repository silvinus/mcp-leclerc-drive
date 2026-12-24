#!/usr/bin/env node
/**
 * Egress proxy for the Home Assistant add-on: the only way out to the Internet
 * for the add-on's Chrome. The add-on's firewall (iptables, by user) drops every
 * outgoing connection except this proxy's, so what is not let through here does
 * not leave the container.
 *
 * - HTTPS tunnels only (CONNECT host:443). Plain HTTP, other ports and IP
 *   literals are refused.
 * - The host must match the allowlist (PROXY_ALLOW: `example.org` exact,
 *   `*.example.org` any subdomain). In PROXY_MODE=observe, a host off the list
 *   is let through but logged as "would-block", to build the list once.
 * - The name is resolved here and every address checked: private, loopback,
 *   link-local, CGNAT, multicast and reserved ranges are refused (no way to reach
 *   Home Assistant or the LAN through the proxy). The connection goes to the
 *   address that was checked, not to a second lookup.
 * - Every decision is logged as one JSON line on stdout.
 * - Listens on 127.0.0.1 only. Node's standard library only.
 */

import { lookup } from "node:dns/promises";
import { createServer, IncomingMessage } from "node:http";
import { BlockList, connect, isIP } from "node:net";
import { Duplex } from "node:stream";
import { pathToFileURL } from "node:url";

export type ProxyMode = "enforce" | "observe";

export interface ProxyOptions {
  port: number;
  allow: string[];
  mode: ProxyMode;
  /** Resolver, replaceable in tests. */
  resolve?: (host: string) => Promise<Array<{ address: string; family: number }>>;
  log?: (entry: Record<string, unknown>) => void;
  /** Pauses between DNS attempts, in ms (tests). */
  dnsRetryMs?: number[];
}

const HOSTNAME = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** Normalize and validate one allowlist entry: `host.tld` or `*.host.tld`. */
export function parseAllowEntry(raw: string): string {
  const e = raw.trim().toLowerCase();
  const name = e.startsWith("*.") ? e.slice(2) : e;
  if (!HOSTNAME.test(name)) throw new Error(`PROXY_ALLOW : entrée invalide « ${raw} »`);
  return e;
}

export function hostAllowed(host: string, allow: string[]): boolean {
  const h = host.toLowerCase();
  return allow.some((e) => (e.startsWith("*.") ? h.endsWith(e.slice(1)) && h.length > e.length - 1 : h === e));
}

const BLOCKED = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const) {
  BLOCKED.addSubnet(net, prefix, "ipv4");
}
for (const [net, prefix] of [
  // No ::ffff:0:0/96 here: BlockList checks IPv4 addresses against IPv6 rules as
  // IPv4-mapped addresses, so that rule would block every IPv4 address.
  // Mapped addresses are refused in isPrivateAddress() instead.
  ["::", 128],
  ["::1", 128],
  ["64:ff9b::", 96],
  ["100::", 64],
  ["2001:db8::", 32],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  BLOCKED.addSubnet(net, prefix, "ipv6");
}

/** True for an address the proxy must never connect to. */
export function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return true;
  if (family === 6) {
    // Canonical form (URL normalizes `0:0:0:0:0:ffff:…` to `::ffff:…`). A DNS
    // answer never needs an IPv4-mapped address: refuse them all.
    const url = new URL("http://localhost/");
    url.hostname = `[${address}]`;
    const canonical = url.hostname.toLowerCase();
    if (canonical.startsWith("[::ffff:")) return true;
  }
  return BLOCKED.check(address, family === 4 ? "ipv4" : "ipv6");
}

/** `host:port` of a CONNECT request, or null. */
export function parseConnectTarget(target: string | undefined): { host: string; port: number } | null {
  const m = /^([^\s:/[\]]+):(\d{1,5})$/.exec(target ?? "");
  if (!m) return null;
  return { host: m[1].toLowerCase(), port: Number(m[2]) };
}

/** Pauses before asking the DNS again: a short outage (the Pi restarting) should not fail a page. */
const DNS_RETRY_MS = [1_000, 3_000];

async function resolveWithRetry(
  resolve: NonNullable<ProxyOptions["resolve"]>,
  host: string,
  pauses: number[],
): ReturnType<NonNullable<ProxyOptions["resolve"]>> {
  for (const pause of pauses) {
    try {
      return await resolve(host);
    } catch {
      await new Promise((r) => setTimeout(r, pause));
    }
  }
  return resolve(host);
}

export function startEgressProxy(opts: ProxyOptions): Promise<ReturnType<typeof createServer>> {
  const allow = opts.allow.map(parseAllowEntry);
  const resolve = opts.resolve ?? ((h: string) => lookup(h, { all: true, verbatim: true }));
  const log = opts.log ?? ((e: Record<string, unknown>) => console.log(JSON.stringify(e)));
  const record = (entry: Record<string, unknown>) => log({ t: new Date().toISOString(), ...entry });

  const server = createServer((req, res) => {
    // Plain HTTP through the proxy: never.
    record({ method: req.method, host: req.headers.host ?? "", decision: "block", reason: "plain-http" });
    res.writeHead(403, { "Content-Type": "text/plain" });
    res.end("Blocked by egress proxy\n");
  });

  server.on("connect", (req: IncomingMessage, client: Duplex, head: Buffer) => {
    const deny = (reason: string, host = req.url ?? "") => {
      record({ method: "CONNECT", host, decision: "block", reason });
      client.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
    };
    client.on("error", () => undefined);
    const target = parseConnectTarget(req.url);
    if (!target) return deny("bad-target");
    if (target.port !== 443) return deny("port", `${target.host}:${target.port}`);
    if (isIP(target.host) !== 0 || !HOSTNAME.test(target.host)) return deny("not-a-hostname", target.host);

    const listed = hostAllowed(target.host, allow);
    if (!listed && opts.mode === "enforce") return deny("not-allowed", target.host);

    resolveWithRetry(resolve, target.host, opts.dnsRetryMs ?? DNS_RETRY_MS)
      .then((addrs) => {
        if (client.destroyed) return; // Chrome gave up while the DNS was asked again
        if (addrs.length === 0) return deny("no-address", target.host);
        const bad = addrs.find((a) => isPrivateAddress(a.address));
        if (bad) return deny(`private-address ${bad.address}`, target.host);
        const address = addrs[0].address;
        record({
          method: "CONNECT",
          host: target.host,
          address,
          decision: listed ? "allow" : "would-block",
        });
        const upstream = connect({ host: address, port: 443 }, () => {
          client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (head.length) upstream.write(head);
          upstream.pipe(client);
          client.pipe(upstream);
        });
        upstream.setTimeout(120_000, () => upstream.destroy());
        upstream.on("error", () => client.destroy());
        client.on("close", () => upstream.destroy());
      })
      .catch(() => deny("dns-failure", target.host));
  });

  return new Promise((ok, fail) => {
    server.once("error", fail);
    server.listen(opts.port, "127.0.0.1", () => ok(server));
  });
}

/** Entry point: `node dist/egress-proxy.js`, configured by PROXY_PORT, PROXY_ALLOW, PROXY_MODE. */
async function main() {
  const port = Number(process.env.PROXY_PORT ?? "3128");
  const mode = (process.env.PROXY_MODE ?? "enforce") as ProxyMode;
  if (mode !== "enforce" && mode !== "observe") throw new Error(`PROXY_MODE invalide : ${mode}`);
  const allow = (process.env.PROXY_ALLOW ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  await startEgressProxy({ port, allow, mode });
  console.error(`egress-proxy: 127.0.0.1:${port}, mode ${mode}, ${allow.length} allowed host pattern(s)`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error("egress-proxy: fatal:", err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
