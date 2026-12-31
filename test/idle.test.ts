import assert from "node:assert/strict";
import { test } from "node:test";

import { countConnections, viewerConnected, watchViewer } from "../src/viewer.js";
import { fakeChrome } from "./fake-chrome.js";

const STORE = "https://fd9-courses.leclercdrive.fr/magasin-053701-053701/recherche.aspx";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A fake Chrome whose quit() is only counted. */
function idle(ms: number, inUse?: () => boolean, body = "ok") {
  const chrome = fakeChrome(() => ({ body }), { idleCloseMs: ms, inUse });
  const quits: number[] = [];
  chrome.session.quit = async () => void quits.push(Date.now());
  return { ...chrome, quits };
}

test("Chrome is quit once idle, not before, and again after the next use", async () => {
  const { session, quits } = idle(80);
  await session.fetch({ url: STORE }, STORE);
  await sleep(40);
  await session.fetch({ url: STORE }, STORE); // starts the count again
  await sleep(50);
  assert.equal(quits.length, 0);
  await sleep(120);
  assert.equal(quits.length, 1);
  await session.fetch({ url: STORE }, STORE);
  await sleep(200);
  assert.equal(quits.length, 2);
});

test("Chrome is never quit under a request that outlasts the idle time", async () => {
  const { session, quits } = idle(30);
  const raw = session as unknown as { fetchInPage: () => Promise<unknown> };
  raw.fetchInPage = () => sleep(150);
  const slow = session.fetch({ url: STORE }, STORE);
  await sleep(100);
  assert.equal(quits.length, 0);
  await slow;
  await sleep(100);
  assert.equal(quits.length, 1);
});

test("Chrome stays open while someone looks at the window", async () => {
  let watching = true;
  const { session, quits } = idle(30, () => watching);
  await session.fetch({ url: STORE }, STORE);
  await sleep(150);
  assert.equal(quits.length, 0);
  watching = false;
  await sleep(100);
  assert.equal(quits.length, 1);
});

test("without an idle time, Chrome is never quit", async () => {
  const { session, quits } = idle(0);
  await session.fetch({ url: STORE }, STORE);
  await sleep(60);
  assert.equal(quits.length, 0);
});

const TABLE = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:170C 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1001        0 1
   1: 0100007F:170C 0100007F:C350 01 00000000:00000000 00:00000000 00000000  1001        0 2
   2: 0100007F:C350 0100007F:170C 01 00000000:00000000 00:00000000 00000000  1001        0 3
   3: 0100007F:170C 0100007F:C351 06 00000000:00000000 00:00000000 00000000     0        0 0
`;

test("a viewer is an established connection accepted on the VNC port", () => {
  assert.equal(countConnections(TABLE, 5900), 1); // not the listener, the client side, or TIME_WAIT
  assert.equal(countConnections(TABLE, 5901), 0);
  assert.equal(countConnections("", 5900), 0);
  assert.equal(viewerConnected(5900, ["/nonexistent"]), false);
});

test("a viewer's arrival is signalled once per visit", async () => {
  let present = false;
  let arrivals = 0;
  const stop = watchViewer(() => present, () => arrivals++, 5);
  try {
    await sleep(40);
    assert.equal(arrivals, 0);
    present = true;
    await sleep(60);
    assert.equal(arrivals, 1);
    present = false;
    await sleep(60);
    present = true;
    await sleep(60);
    assert.equal(arrivals, 2);
  } finally {
    stop();
  }
});
