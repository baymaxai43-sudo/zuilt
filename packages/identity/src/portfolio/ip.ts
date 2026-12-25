import { isIP } from 'node:net';

/**
 * Address classification for SSRF protection. Only globally routable unicast
 * addresses are "public"; everything else (loopback, private, link-local incl. the
 * cloud metadata address 169.254.169.254, CGNAT, multicast, reserved, documentation,
 * IPv4-mapped/translated IPv6 forms of those…) is refused.
 */

type V4Range = [number, number, number, number, number];

const BLOCKED_V4: V4Range[] = [
  [0, 0, 0, 0, 8], // "this network"
  [10, 0, 0, 0, 8], // private
  [100, 64, 0, 0, 10], // CGNAT
  [127, 0, 0, 0, 8], // loopback
  [169, 254, 0, 0, 16], // link-local, cloud metadata
  [172, 16, 0, 0, 12], // private
  [192, 0, 0, 0, 24], // IETF protocol assignments
  [192, 0, 2, 0, 24], // TEST-NET-1
  [192, 88, 99, 0, 24], // 6to4 relay anycast
  [192, 168, 0, 0, 16], // private
  [198, 18, 0, 0, 15], // benchmarking
  [198, 51, 100, 0, 24], // TEST-NET-2
  [203, 0, 113, 0, 24], // TEST-NET-3
  [224, 0, 0, 0, 4], // multicast
  [240, 0, 0, 0, 4], // reserved + broadcast
];

function v4ToInt(parts: number[]): number {
  return ((parts[0]! << 24) >>> 0) + (parts[1]! << 16) + (parts[2]! << 8) + parts[3]!;
}

export function parseIpv4(ip: string): number[] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
  return nums.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? nums : null;
}

function isPublicV4(parts: number[]): boolean {
  const value = v4ToInt(parts);
  return !BLOCKED_V4.some(([a, b, c, d, bits]) => {
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return (value & mask) >>> 0 === (v4ToInt([a, b, c, d]) & mask) >>> 0;
  });
}

/** Expand an IPv6 address (with optional embedded IPv4 and zone) into 16 bytes. */
export function parseIpv6(input: string): number[] | null {
  let ip = input.replace(/^\[|\]$/g, '');
  const zone = ip.indexOf('%');
  if (zone >= 0) ip = ip.slice(0, zone);
  let tail: number[] = [];
  const lastColon = ip.lastIndexOf(':');
  if (ip.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4(ip.slice(lastColon + 1));
    if (!v4) return null;
    tail = v4;
    ip = `${ip.slice(0, lastColon + 1)}0:0`;
  }
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const toGroups = (s: string) => (s === '' ? [] : s.split(':'));
  const head = toGroups(halves[0]!);
  const rest = halves.length === 2 ? toGroups(halves[1]!) : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? head.length !== 8 : missing < 1) return null;
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...rest];
  const bytes: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    const n = Number.parseInt(g, 16);
    bytes.push(n >> 8, n & 0xff);
  }
  if (tail.length) bytes.splice(12, 4, ...tail);
  return bytes.length === 16 ? bytes : null;
}

function prefix(bytes: number[], pattern: number[], bits: number): boolean {
  for (let i = 0; i < bits; i++) {
    const byte = i >> 3;
    const bit = 7 - (i & 7);
    if (((bytes[byte]! >> bit) & 1) !== (((pattern[byte] ?? 0) >> bit) & 1)) return false;
  }
  return true;
}

function isPublicV6(b: number[]): boolean {
  const zeroes = (n: number) => b.slice(0, n).every((x) => x === 0);
  if (zeroes(16)) return false; // ::
  if (zeroes(15) && b[15] === 1) return false; // ::1
  // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible (::a.b.c.d): judge the IPv4.
  if (zeroes(10) && b[10] === 0xff && b[11] === 0xff) return isPublicV4(b.slice(12));
  if (zeroes(12)) return isPublicV4(b.slice(12));
  const blocked: [number[], number][] = [
    [[0x00, 0x64, 0xff, 0x9b], 96], // NAT64 64:ff9b::/96 (embeds IPv4)
    [[0x00, 0x64, 0xff, 0x9b, 0x00, 0x01], 48], // local-use NAT64
    [[0x01, 0x00], 64], // discard-only 100::/64
    [[0x20, 0x01, 0x00], 23], // IETF protocol assignments incl. Teredo 2001::/32
    [[0x20, 0x01, 0x0d, 0xb8], 32], // documentation
    [[0x20, 0x02], 16], // 6to4 (embeds IPv4)
    [[0xfc], 7], // unique local
    [[0xfe, 0x80], 10], // link-local
    [[0xfe, 0xc0], 10], // site-local (deprecated)
    [[0xff], 8], // multicast
  ];
  return !blocked.some(([pattern, bits]) => prefix(b, pattern, bits));
}

/** True only for globally routable unicast addresses. Anything unparsable is not public. */
export function isPublicAddress(ip: string): boolean {
  const family = isIP(ip.replace(/^\[|\]$/g, '').replace(/%.*$/, ''));
  if (family === 4) {
    const v4 = parseIpv4(ip);
    return v4 !== null && isPublicV4(v4);
  }
  if (family === 6) {
    const v6 = parseIpv6(ip);
    return v6 !== null && isPublicV6(v6);
  }
  return false;
}
