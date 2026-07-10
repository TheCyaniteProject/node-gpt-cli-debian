/**
 * Validates tool network destinations and blocks loopback, private, link-local,
 * metadata, and unsupported endpoints unless an explicit policy permits them.
 *
 * @module tools/network-policy
 */

import dns from "node:dns/promises";
import net from "node:net";

const BLOCKED_HOSTS = new Set(["localhost", "localhost.localdomain", "metadata.google.internal"]);

function blockedIpv4(address) {
  const octets = address.split(".").map(Number);
  return octets[0] === 0 || octets[0] === 10 || octets[0] === 127 ||
    (octets[0] === 169 && octets[1] === 254) ||
    (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) ||
    (octets[0] === 192 && octets[1] === 168) ||
    (octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127);
}

function blockedIp(address) {
  if (net.isIPv4(address)) return blockedIpv4(address);
  if (net.isIPv6(address)) {
    const normalized = address.toLowerCase();
    return normalized === "::1" || normalized === "::" || normalized.startsWith("fe80:") ||
      normalized.startsWith("fc") || normalized.startsWith("fd");
  }
  return false;
}

/** Validates a URL and all resolved addresses, returning its normalized URL. */
export async function validateNetworkUrl(value, { allowPrivate = false, lookup = dns.lookup } = {}) {
  let url;
  try { url = new URL(value); } catch { throw new Error("Invalid network URL."); }
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("Only HTTP(S) URLs are allowed.");
  if (url.username || url.password) throw new Error("Credentials in tool URLs are not allowed.");
  const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!allowPrivate && BLOCKED_HOSTS.has(hostname)) throw new Error("Local or metadata network destinations are blocked.");
  const addresses = net.isIP(hostname) ? [{ address: hostname }] : await lookup(hostname, { all: true });
  if (!allowPrivate && addresses.some(({ address }) => blockedIp(address))) {
    throw new Error("Private, loopback, or link-local network destinations are blocked.");
  }
  return url;
}

