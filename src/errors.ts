/**
 * Errors that mean "every following request would fail the same way": the
 * site blocks us (DataDome, expired session, landed elsewhere) or Chrome is
 * not usable. A batch (add_many) stops at the first one instead of repeating
 * requests against a blocked site.
 */
export class BlockingError extends Error {
  readonly blocking = true;

  constructor(message: string) {
    super(message);
    this.name = "BlockingError";
  }
}

/**
 * The network failed before Leclerc Drive answered (DNS down, no route, time-out).
 * A batch still stops on it, but the site did not refuse anything: it is worth
 * trying again a little later, and it is not reported as "blocked".
 */
export class NetworkError extends BlockingError {
  readonly network = true;

  constructor(message: string) {
    super(message);
    this.name = "NetworkError";
  }
}

/**
 * Chrome navigation errors that are the network's fault. A connection the other
 * side resets, refuses or closes is left out: that may be the site saying no.
 */
const NETWORK_NAVIGATION_ERRORS = new Set([
  "net::ERR_TUNNEL_CONNECTION_FAILED", // the egress proxy could not resolve or reach the host
  "net::ERR_PROXY_CONNECTION_FAILED",
  "net::ERR_NAME_NOT_RESOLVED",
  "net::ERR_NAME_RESOLUTION_FAILED",
  "net::ERR_INTERNET_DISCONNECTED",
  "net::ERR_NETWORK_CHANGED",
  "net::ERR_ADDRESS_UNREACHABLE",
  "net::ERR_CONNECTION_TIMED_OUT",
  "net::ERR_TIMED_OUT",
]);

export function navigationError(url: string, errorText: string): BlockingError {
  const message = `Chrome n'a pas pu ouvrir ${url} (${errorText}).`;
  return NETWORK_NAVIGATION_ERRORS.has(errorText) ? new NetworkError(message) : new BlockingError(message);
}

/**
 * The page came back, but not in the shape this version reads: Leclerc Drive
 * changed something. Said plainly, instead of an empty result that looks like
 * "no product".
 */
export class SiteChangedError extends Error {
  constructor(what: string) {
    super(
      `Leclerc Drive semble avoir changé ${what} : cette version de mcp-leclerc-drive ne sait plus ` +
        `la lire. Mets le serveur à jour ; si c'est déjà la dernière version, signale-le dans une ` +
        `issue du dépôt GitHub silvinus/mcp-leclerc-drive (résultat de l'outil diagnostic à l'appui).`,
    );
    this.name = "SiteChangedError";
  }
}

export function isBlocking(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { blocking?: unknown }).blocking === true;
}

export function isNetworkError(err: unknown): boolean {
  return err instanceof NetworkError;
}

/** What /status calls blocked: the site or Chrome is in the way, not a network cut. */
export function isSiteBlocking(err: unknown): boolean {
  return isBlocking(err) && !isNetworkError(err);
}
