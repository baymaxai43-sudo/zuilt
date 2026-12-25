import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { isPublicAddress } from './ip';

/**
 * Portfolio URL validation (spec §7, §16 "SSRF protection for portfolio URLs").
 *
 * Static checks (on submit and before every request, including each redirect hop):
 * http/https only, no credentials, default ports only, a real public hostname (no IP
 * literals in any notation, no single-label or internal-looking names).
 * Network checks (before every request): every address the hostname resolves to must
 * be public; the request is then pinned to a checked address (no DNS rebinding).
 */

export type UrlRefusal =
  | 'invalid_url'
  | 'scheme_not_allowed'
  | 'credentials_not_allowed'
  | 'port_not_allowed'
  | 'ip_literal_not_allowed'
  | 'host_not_allowed'
  | 'url_too_long'
  | 'dns_failed'
  | 'address_not_allowed';

export class UrlNotAllowedError extends Error {
  constructor(readonly reason: UrlRefusal) {
    super(reason);
    this.name = 'UrlNotAllowedError';
  }
}

const BLOCKED_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.intranet',
  '.lan',
  '.home',
  '.corp',
  '.private',
  '.home.arpa',
  '.arpa',
  '.test',
  '.example',
  '.invalid',
];
const BLOCKED_HOSTS = new Set(['localhost', 'metadata.google.internal', 'metadata']);

export interface NormalisedUrl {
  url: string;
  host: string;
}

/** Validate and normalise a user-supplied URL (no network). Throws UrlNotAllowedError. */
export function normalisePortfolioUrl(raw: string): NormalisedUrl {
  const trimmed = raw.trim();
  if (trimmed.length === 0) throw new UrlNotAllowedError('invalid_url');
  if (trimmed.length > 2048) throw new UrlNotAllowedError('url_too_long');
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let u: URL;
  try {
    u = new URL(withScheme);
  } catch {
    throw new UrlNotAllowedError('invalid_url');
  }
  return checkParsedUrl(u);
}

export function checkParsedUrl(u: URL): NormalisedUrl {
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new UrlNotAllowedError('scheme_not_allowed');
  }
  if (u.username || u.password) throw new UrlNotAllowedError('credentials_not_allowed');
  if (u.port !== '') throw new UrlNotAllowedError('port_not_allowed'); // only 80/443 (defaults)
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  // WHATWG URL parsing already turns 2130706433, 0x7f.1, 0177.0.0.1 … into dotted IPv4.
  if (host.startsWith('[') || isIP(host) !== 0)
    throw new UrlNotAllowedError('ip_literal_not_allowed');
  if (
    host.length === 0 ||
    host.length > 253 ||
    !host.includes('.') ||
    BLOCKED_HOSTS.has(host) ||
    BLOCKED_SUFFIXES.some((s) => host.endsWith(s)) ||
    !/^[a-z0-9.-]+$/.test(host) ||
    host.split('.').some((label) => label.length === 0 || label.length > 63)
  ) {
    throw new UrlNotAllowedError('host_not_allowed');
  }
  u.hostname = host;
  u.hash = '';
  const url = u.toString();
  if (url.length > 2048) throw new UrlNotAllowedError('url_too_long');
  return { url, host };
}

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export type Resolver = (hostname: string) => Promise<ResolvedAddress[]>;
export type AddressPolicy = (address: string) => boolean;

export const systemResolver: Resolver = async (hostname) => {
  const results = await dnsLookup(hostname, { all: true, verbatim: true });
  return results.map((r) => ({ address: r.address, family: r.family === 6 ? 6 : 4 }));
};

/**
 * Resolve a hostname and require EVERY address to be public (a mix is refused, so
 * round-robin tricks cannot sneak an internal address in). Returns the address the
 * request must be pinned to.
 */
export async function resolvePublicAddress(
  hostname: string,
  resolver: Resolver = systemResolver,
  isAllowed: AddressPolicy = isPublicAddress,
): Promise<ResolvedAddress> {
  let addresses: ResolvedAddress[];
  try {
    addresses = await resolver(hostname);
  } catch {
    throw new UrlNotAllowedError('dns_failed');
  }
  if (addresses.length === 0) throw new UrlNotAllowedError('dns_failed');
  if (!addresses.every((a) => isAllowed(a.address))) {
    throw new UrlNotAllowedError('address_not_allowed');
  }
  return addresses[0]!;
}
