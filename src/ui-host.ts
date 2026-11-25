import { isIP } from 'node:net';

import { CphError } from './errors.js';

/** The page is loopback-only unless the human opts into another address with `--host`. */
export const DEFAULT_UI_HOST = '127.0.0.1';

/**
 * The address `cph ui` binds, in the forms the socket, the printed URL and the `Host`
 * allowlist each need.
 */
export interface UiHost {
  /** The bare address handed to `server.listen`; an IPv6 literal has no brackets. */
  bind: string;
  /** The host as it appears in a URL; an IPv6 literal keeps its brackets. */
  urlHost: string;
  /** The lower-cased name a `Host` header is compared against. */
  name: string;
}

const HOSTNAME = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i;

/**
 * Reads one `--host` value, keeping IPv6 literals bracketed in the URL and bare on the socket.
 * `0.0.0.0` and `::` mean every interface, which would expose the page to the whole network,
 * so they are refused: the human names the tailnet address the phone will use instead.
 */
export function parseUiHost(raw: string): UiHost {
  const value = raw.trim();
  const bracketed = value.startsWith('[') && value.endsWith(']');
  const bare = bracketed ? value.slice(1, -1) : value;
  const version = isIP(bare);
  if (bare === '' || (version === 0 && !HOSTNAME.test(bare))) {
    throw new CphError(`--host must be an IP address or hostname, not "${value}"`);
  }
  if (bracketed && version !== 6) {
    throw new CphError(`--host must be an IP address or hostname, not "${value}"`);
  }
  // A URL spells an IPv6 literal one canonical way, which is how the phone's `Host` arrives.
  const address = version === 6 ? new URL(`http://[${bare}]`).hostname.slice(1, -1) : bare;
  if (isWildcard(address)) {
    throw wildcardError(value);
  }
  const urlHost = version === 6 ? `[${address}]` : address;
  return { bind: address, urlHost, name: address.toLowerCase() };
}

/** Every interface, in the canonical forms an IP literal or a bound socket reports. */
export function isWildcard(address: string): boolean {
  return ['0.0.0.0', '::', '::ffff:0:0', '::ffff:0.0.0.0'].includes(address);
}

/** The refusal for a `--host` that would serve the page on every interface. */
export function wildcardError(value: string): CphError {
  return new CphError(
    `--host must name one address, not "${value}"; pass the Tailscale IP or MagicDNS name the phone will use`,
  );
}

