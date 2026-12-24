/**
 * Daily read-only refresh for the dashboard (fork, Home Assistant add-on).
 *
 * Once a day, at times the user chose, the server reads the account's usual
 * products page and/or the cart, like a person opening those pages. That is
 * all: nothing is added, changed or ordered. The readings go through the same
 * throttled request queue as the tools, and the price journal notes them, so
 * GET /status can flag offers on usual products and a cart line whose price or
 * availability moved since it was filled.
 */

import { localDay } from "./status.js";

export interface WatchJob {
  /** Short name, for logs. */
  name: string;
  /** Local time of day, "HH:MM". */
  at: string;
  run: () => Promise<void>;
}

/** A job still runs this long after its time (the add-on was down, the Pi asleep…), then waits for tomorrow. */
export const WATCH_WINDOW_MIN = 120;

/** After a network cut, a job is tried again this many times at most, this far apart, inside its window. */
export const WATCH_MAX_RETRIES = 3;
export const WATCH_RETRY_MIN = 10;

/** "8:30" or "08:30" → minutes after midnight; anything else → undefined. */
export function parseClock(s: string | undefined): number | undefined {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec((s ?? "").trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : undefined;
}

/** The jobs to run now: past their time today, inside the window, not yet run today. */
export function dueJobs(now: Date, jobs: WatchJob[], lastRun: Map<string, string>): WatchJob[] {
  const day = localDay(now);
  const minutes = now.getHours() * 60 + now.getMinutes();
  return jobs.filter((j) => {
    const at = parseClock(j.at);
    return at !== undefined && lastRun.get(j.name) !== day && minutes >= at && minutes < at + WATCH_WINDOW_MIN;
  });
}

/**
 * Check every minute and run what is due, one job at a time. A failed job is
 * not retried the same day (no hammering a blocked site), unless `retryable`
 * says the network failed: the site never saw that one. Returns a stop function.
 */
export function startWatch(
  jobs: WatchJob[],
  onError: (job: WatchJob, err: unknown) => void,
  opts: { retryable?: (err: unknown) => boolean; now?: () => Date; intervalMs?: number } = {},
): () => void {
  const now = opts.now ?? (() => new Date());
  const lastRun = new Map<string, string>();
  const retries = new Map<string, { day: string; count: number; notBefore: number }>();
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      for (const job of dueJobs(now(), jobs, lastRun)) {
        const day = localDay(now());
        const retry = retries.get(job.name);
        if (retry?.day === day && now().getTime() < retry.notBefore) continue;
        lastRun.set(job.name, day);
        try {
          await job.run();
        } catch (err) {
          onError(job, err);
          const count = (retry?.day === day ? retry.count : 0) + 1;
          if (opts.retryable?.(err) && count <= WATCH_MAX_RETRIES) {
            retries.set(job.name, { day, count, notBefore: now().getTime() + WATCH_RETRY_MIN * 60_000 });
            lastRun.delete(job.name); // due again
          }
        }
      }
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => void tick(), opts.intervalMs ?? 60_000);
  timer.unref();
  return () => clearInterval(timer);
}
