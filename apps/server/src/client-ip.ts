import { isIP } from "node:net";
import { env } from "@cockpit-chess/env/server";
import { getConnInfo } from "@hono/node-server/conninfo";
import type { Context } from "hono";
import { isPrivateIp } from "./private-ip.js";

/**
 * Resolve the client's rate-limit bucket for an anonymous request: the client
 * address from {@link resolveClientAddress}, normalized by {@link clientIpKey}
 * (IPv4 unchanged, IPv4-mapped IPv6 as IPv4, other IPv6 as its /64 network
 * address). This is the key (and the `clientIp` on the oRPC context) for every
 * IP-keyed limiter and budget: traffic that isn't tied to a user id (sign-up,
 * sign-in, OTP, CLI, runner claims, anonymous budgets).
 */
export function resolveClientIp(c: Context): string {
  return clientIpKey(resolveClientAddress(c));
}

/**
 * The bucket one client address is limited in. One IPv6 subscriber is
 * normally handed a whole /64 (or more), and every address in it is theirs to
 * use, so keying on the full address would give each of them 2^64 fresh
 * budgets. The /64 network address is itself a valid IPv6 literal, so callers
 * that check `isIP` keep working. IPv4-mapped IPv6 (`::ffff:1.2.3.4`, what a
 * dual-stack socket reports for an IPv4 peer) is the IPv4 client itself.
 * Anything that is not an IP literal (`"unknown"`) is returned unchanged.
 */
export function clientIpKey(address: string): string {
  const version = isIP(address);
  if (version !== 6) return address;
  const groups = expandIpv6(address.split("%")[0] ?? address);
  if (!groups) return address;
  const mapped =
    groups.slice(0, 5).every((group) => group === 0) &&
    groups[5] === 0xffff &&
    `${(groups[6] ?? 0) >> 8}.${(groups[6] ?? 0) & 0xff}.${(groups[7] ?? 0) >> 8}.${(groups[7] ?? 0) & 0xff}`;
  if (mapped) return mapped;
  return `${groups
    .slice(0, 4)
    .map((group) => group.toString(16))
    .join(":")}::`;
}

/** Eight 16-bit groups of a valid IPv6 literal (with or without an embedded IPv4 tail). */
function expandIpv6(address: string): number[] | null {
  let text = address.toLowerCase();
  const tail = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (tail) {
    const [a, b, c, d] = tail.slice(1).map(Number) as [number, number, number, number];
    text = `${text.slice(0, tail.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head = "", rest] = text.split("::");
  const left = head ? head.split(":") : [];
  const right = rest ? rest.split(":") : [];
  const missing = 8 - left.length - right.length;
  if (rest === undefined ? missing !== 0 : missing < 1) return null;
  const groups = [...left, ...Array<string>(rest === undefined ? 0 : missing).fill("0"), ...right];
  const parsed = groups.map((group) => Number.parseInt(group, 16));
  return parsed.length === 8 && parsed.every((group) => Number.isInteger(group)) ? parsed : null;
}

/**
 * Resolve the client address for an anonymous request (unnormalized). Rate
 * limits key on {@link resolveClientIp} instead; this exact address is only
 * for audit records.
 *
 * `X-Forwarded-For` is `<client-supplied>, <appended by hop 1>, <hop 2>, ...`.
 * Everything a client sends is forgeable; each trusted proxy APPENDS the
 * address it received the request from. The chain we read is therefore
 * `[...X-Forwarded-For, socketPeer]`, and only the rightmost entries written
 * by proxies we actually run can be trusted.
 *
 * TRUST_PROXY_HOPS = N (default 0) is the exact number of trusted reverse
 * proxies between the client and the app:
 *
 * - N = 0 (default, or unset): key on the TCP socket peer and ignore
 *   `X-Forwarded-For` entirely. Correct for direct exposure and LAN deploys. A
 *   deployment that sits behind a proxy but leaves N = 0 keys every client on
 *   the proxy's address — one shared bucket — which fails safe (over-limits)
 *   rather than letting clients choose their own key.
 * - N >= 1: the client is the entry N positions left of the socket peer. The
 *   generated Dokploy config sets 1 (Traefik). The app must be reachable ONLY
 *   through that chain, or a direct caller can forge the entries.
 *
 * Some proxies (Azure Application Gateway by default) append the client's
 * source port: `1.2.3.4:5678` or `[2001:db8::1]:5678`. The selected entry has
 * that port removed before validation; a bare IPv6 literal is left alone.
 *
 * There is no private-hop heuristic and no fallback to the leftmost
 * (client-supplied) entry: when the chain is shorter than N + 1, or the
 * selected entry is not an IP literal, the request did not arrive through the
 * configured proxies and is keyed on the socket peer instead.
 */
export function resolveClientAddress(c: Context): string {
  const socket = getConnInfo(c).remote.address || "unknown";
  const header = c.req.header("x-forwarded-for");
  const hops = env.TRUST_PROXY_HOPS ?? 0;
  if (hops === 0) {
    if (header) warnUntrustedForwardedOnce(socket);
    return socket;
  }

  const forwarded = (header ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  // `forwarded[forwarded.length - hops]` is N-from-right in [...xff, socket].
  const selected = forwarded[forwarded.length - hops];
  if (selected === undefined) return socket;
  const candidate = stripForwardedPort(selected);
  if (isIP(candidate) === 0) return socket;
  return candidate;
}

const BRACKETED_V6 = /^\[([^\]]+)\](?::(\d{1,5}))?$/;
const V4_WITH_PORT = /^([^:]+):(\d{1,5})$/;

/**
 * Remove a proxy-appended port from ONE selected entry: `1.2.3.4:5678` →
 * `1.2.3.4`, `[2001:db8::1]:5678` (or `[2001:db8::1]`) → `2001:db8::1`. A
 * bracket form must hold IPv6 and the `host:port` form IPv4; anything else is
 * returned unchanged and fails the caller's `isIP` check. A bare IPv6 literal
 * has several colons and never matches the IPv4 form.
 */
function stripForwardedPort(entry: string): string {
  const bracketed = BRACKETED_V6.exec(entry);
  if (bracketed) {
    const [, host = "", port] = bracketed;
    return isIP(host) === 6 && validPort(port) ? host : entry;
  }
  const v4 = V4_WITH_PORT.exec(entry);
  if (v4) {
    const [, host = "", port] = v4;
    return isIP(host) === 4 && validPort(port) ? host : entry;
  }
  return entry;
}

function validPort(port: string | undefined): boolean {
  return port === undefined || Number(port) <= 65535;
}

let warnedUntrustedForwarded = false;

/**
 * A private socket peer sending X-Forwarded-For while TRUST_PROXY_HOPS is 0 is
 * almost always a reverse proxy the operator has not counted, which collapses
 * every client into the proxy's bucket. Say so once per process; the request
 * is still keyed on the socket peer (a LAN client spoofing the header only
 * triggers this one-time warning).
 */
function warnUntrustedForwardedOnce(socket: string): void {
  if (warnedUntrustedForwarded) return;
  const version = isIP(socket);
  if (version === 0 || !isPrivateIp(socket, version)) return;
  warnedUntrustedForwarded = true;
  console.warn(
    "[client-ip] X-Forwarded-For from a private peer ignored because TRUST_PROXY_HOPS is 0; behind a reverse proxy every client shares one rate-limit bucket. Set TRUST_PROXY_HOPS to the exact proxy count (docs/deployment.md).",
  );
}
