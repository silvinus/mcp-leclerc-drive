import assert from "node:assert/strict";
import { AddressInfo, connect } from "node:net";
import { test } from "node:test";

import { hostAllowed, isPrivateAddress, parseAllowEntry, parseConnectTarget, startEgressProxy } from "../src/egress-proxy.js";

test("allowlist: exact names and *.suffix", () => {
  const allow = ["www.leclercdrive.fr", "*.datadome.co"].map(parseAllowEntry);
  assert.equal(hostAllowed("www.leclercdrive.fr", allow), true);
  assert.equal(hostAllowed("WWW.LeclercDrive.fr", allow), true);
  assert.equal(hostAllowed("fd9-courses.leclercdrive.fr", allow), false);
  assert.equal(hostAllowed("js.datadome.co", allow), true);
  assert.equal(hostAllowed("datadome.co", allow), false);
  assert.equal(hostAllowed("evildatadome.co", allow), false);
  assert.equal(hostAllowed("datadome.co.evil.com", allow), false);
  assert.throws(() => parseAllowEntry("*"), /invalide/);
  assert.throws(() => parseAllowEntry("1.2.3.4"), /invalide/);
});

test("private and reserved addresses are refused", () => {
  for (const a of ["127.0.0.1", "10.1.2.3", "172.30.32.2", "192.168.1.39", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "fd00::1", "fe80::1", "::ffff:192.168.1.1", "::ffff:808:808", "0:0:0:0:0:ffff:c0a8:101", "64:ff9b::808:808", "not-an-ip"]) {
    assert.equal(isPrivateAddress(a), true, a);
  }
  for (const a of ["8.8.8.8", "1.1.1.1", "151.101.1.1", "2a00:1450:4007:80c::200e"]) {
    assert.equal(isPrivateAddress(a), false, a);
  }
});

test("CONNECT target parsing", () => {
  assert.deepEqual(parseConnectTarget("www.leclercdrive.fr:443"), { host: "www.leclercdrive.fr", port: 443 });
  assert.equal(parseConnectTarget("[::1]:443"), null);
  assert.equal(parseConnectTarget("host"), null);
  assert.equal(parseConnectTarget(undefined), null);
});

/** Send a raw CONNECT and return the status line. */
function rawConnect(port: number, target: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = connect(port, "127.0.0.1", () => s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    let data = "";
    s.on("data", (d) => {
      data += d.toString();
      if (data.includes("\r\n")) {
        resolve(data.split("\r\n")[0]);
        s.destroy();
      }
    });
    s.on("error", reject);
  });
}

test("proxy refuses what it must, without touching the network", async () => {
  const logs: Array<Record<string, unknown>> = [];
  const resolve = async (h: string) => (h === "inside.example.org" ? [{ address: "192.168.1.39", family: 4 }] : []);
  const server = await startEgressProxy({
    port: 0,
    allow: ["*.example.org"],
    mode: "enforce",
    resolve,
    log: (e) => logs.push(e),
  });
  const { port } = server.address() as AddressInfo;
  try {
    assert.match(await rawConnect(port, "evil.com:443"), / 403 /);
    assert.match(await rawConnect(port, "1.2.3.4:443"), / 403 /);
    assert.match(await rawConnect(port, "a.example.org:80"), / 403 /);
    assert.match(await rawConnect(port, "inside.example.org:443"), / 403 /);
    const plain = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(plain.status, 403);
  } finally {
    server.close();
  }
  const reasons = logs.map((l) => l.reason);
  assert.deepEqual(reasons, ["not-allowed", "not-a-hostname", "port", "private-address 192.168.1.39", "plain-http"]);
  assert.ok(logs.every((l) => l.decision === "block"));
});

test("proxy asks the DNS again after a failure, a limited number of times", async () => {
  const logs: Array<Record<string, unknown>> = [];
  const calls = new Map<string, number>();
  const resolve = async (h: string) => {
    const n = (calls.get(h) ?? 0) + 1;
    calls.set(h, n);
    // A private answer shows the retry went through, without opening a real connection.
    if (h === "flaky.example.org" && n === 2) return [{ address: "192.168.1.39", family: 4 }];
    throw new Error("EAI_AGAIN");
  };
  const server = await startEgressProxy({
    port: 0,
    allow: ["*.example.org"],
    mode: "enforce",
    resolve,
    log: (e) => logs.push(e),
    dnsRetryMs: [1, 1],
  });
  const { port } = server.address() as AddressInfo;
  try {
    await rawConnect(port, "flaky.example.org:443");
    await rawConnect(port, "down.example.org:443");
  } finally {
    server.close();
  }
  assert.deepEqual(logs.map((l) => l.reason), ["private-address 192.168.1.39", "dns-failure"]);
  assert.equal(calls.get("flaky.example.org"), 2);
  assert.equal(calls.get("down.example.org"), 3);
});
