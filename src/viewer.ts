/**
 * Is someone looking at the server's Chrome window? (fork, Home Assistant add-on)
 *
 * In the add-on the window is shown through x11vnc, on a local port. An
 * established connection to that port means a person has the panel open, maybe
 * in the middle of logging in: Chrome must then be there, and must not be
 * closed for being idle. Read from the kernel's own table: no extra program.
 */

import { readFileSync } from "node:fs";

/** TCP state "ESTABLISHED" in /proc/net/tcp. */
const ESTABLISHED = "01";

/** Established connections accepted on local `port`, in the text of /proc/net/tcp or tcp6. */
export function countConnections(table: string, port: number): number {
  const suffix = ":" + port.toString(16).toUpperCase().padStart(4, "0");
  let n = 0;
  for (const line of table.split("\n").slice(1)) {
    const [, local, , state] = line.trim().split(/\s+/);
    if (state === ESTABLISHED && local?.toUpperCase().endsWith(suffix)) n++;
  }
  return n;
}

/** True when a viewer is connected to `port`. Unreadable tables (not Linux) count as nobody. */
export function viewerConnected(port: number, files = ["/proc/net/tcp", "/proc/net/tcp6"]): boolean {
  return files.some((f) => {
    try {
      return countConnections(readFileSync(f, "utf8"), port) > 0;
    } catch {
      return false;
    }
  });
}

/** Call `onArrive` each time a viewer shows up after nobody was there. Returns a stop function. */
export function watchViewer(present: () => boolean, onArrive: () => void, intervalMs = 2000): () => void {
  let was = false;
  const timer = setInterval(() => {
    const is = present();
    if (is && !was) onArrive();
    was = is;
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
