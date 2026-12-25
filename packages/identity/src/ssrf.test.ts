import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FirecrawlAdapter, fetchPortfolioPage } from './portfolio/fetcher';
import { isPublicAddress, parseIpv6 } from './portfolio/ip';
import { isAllowedByRobots } from './portfolio/robots';
import { safeFetch, SafeFetchError } from './portfolio/safe-fetch';
import {
  normalisePortfolioUrl,
  resolvePublicAddress,
  UrlNotAllowedError,
  type Resolver,
} from './portfolio/url';
import { TestOnlyPortfolioAdapter } from './testing';

describe('address classification', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254', // cloud metadata
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '255.255.255.255',
    '198.18.0.1',
    '::',
    '::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:169.254.169.254',
    '::127.0.0.1',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'fe80::1%eth0',
    'ff02::1',
    '64:ff9b::a9fe:a9fe',
    '2001:db8::1',
    '2002:7f00:1::1',
    '2001:0:4136:e378::1', // Teredo
    'not-an-ip',
    '',
  ])('refuses %s', (ip) => {
    expect(isPublicAddress(ip)).toBe(false);
  });

  it.each([
    '8.8.8.8',
    '1.1.1.1',
    '151.101.1.69',
    '2606:4700:4700::1111',
    '2a00:1450:4001:80b::200e',
  ])('allows public %s', (ip) => {
    expect(isPublicAddress(ip)).toBe(true);
  });

  it('parses IPv6 forms', () => {
    expect(parseIpv6('::1')).toEqual([...Array(15).fill(0), 1]);
    expect(parseIpv6('1:2:3:4:5:6:7:8:9')).toBeNull();
    expect(parseIpv6('::ffff:1.2.3.4')?.slice(12)).toEqual([1, 2, 3, 4]);
  });
});

describe('portfolio URL validation (static)', () => {
  it('normalises good URLs and adds https', () => {
    expect(normalisePortfolioUrl('ada.dev/work#top')).toEqual({
      url: 'https://ada.dev/work',
      host: 'ada.dev',
    });
    expect(normalisePortfolioUrl('HTTP://Example.COM./x?y=1').url).toBe('http://example.com/x?y=1');
  });

  it.each([
    ['ftp://ada.dev', 'scheme_not_allowed'],
    ['file:///etc/passwd', 'scheme_not_allowed'],
    ['javascript:alert(1)', 'scheme_not_allowed'],
    ['gopher://ada.dev:70/', 'scheme_not_allowed'],
    ['https://user:pass@ada.dev', 'credentials_not_allowed'],
    ['https://ada.dev:8080/', 'port_not_allowed'],
    ['https://ada.dev:443/', null], // explicit default port is normalised away
    ['http://127.0.0.1/', 'ip_literal_not_allowed'],
    ['http://2130706433/', 'ip_literal_not_allowed'], // decimal 127.0.0.1
    ['http://0x7f.1/', 'ip_literal_not_allowed'],
    ['http://0177.0.0.1/', 'ip_literal_not_allowed'],
    ['http://[::1]/', 'ip_literal_not_allowed'],
    ['http://[::ffff:169.254.169.254]/', 'ip_literal_not_allowed'],
    ['http://169.254.169.254/latest/meta-data', 'ip_literal_not_allowed'],
    ['http://localhost/', 'host_not_allowed'],
    ['http://metadata.google.internal/', 'host_not_allowed'],
    ['http://intranet/', 'host_not_allowed'],
    ['http://printer.local/', 'host_not_allowed'],
    ['http://db.internal/', 'host_not_allowed'],
    ['http://app.localhost/', 'host_not_allowed'],
    ['', 'invalid_url'],
    [`https://ada.dev/${'a'.repeat(2100)}`, 'url_too_long'],
  ])('%s → %s', (raw, reason) => {
    if (reason === null) {
      expect(normalisePortfolioUrl(raw).url).toBe('https://ada.dev/');
      return;
    }
    const error = (() => {
      try {
        normalisePortfolioUrl(raw);
      } catch (e) {
        return e;
      }
    })();
    expect(error).toBeInstanceOf(UrlNotAllowedError);
    expect((error as UrlNotAllowedError).reason).toBe(reason);
  });
});

describe('DNS resolution checks', () => {
  const resolver =
    (map: Record<string, string[]>): Resolver =>
    async (host) => {
      const list = map[host];
      if (!list) throw new Error('ENOTFOUND');
      return list.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
    };

  it('requires every resolved address to be public (no rebinding via mixed answers)', async () => {
    const r = resolver({
      'good.dev': ['93.184.216.34'],
      'evil.dev': ['93.184.216.34', '10.0.0.5'],
      'meta.dev': ['169.254.169.254'],
      'v6.dev': ['::ffff:127.0.0.1'],
    });
    await expect(resolvePublicAddress('good.dev', r)).resolves.toEqual({
      address: '93.184.216.34',
      family: 4,
    });
    for (const host of ['evil.dev', 'meta.dev', 'v6.dev']) {
      await expect(resolvePublicAddress(host, r)).rejects.toMatchObject({
        reason: 'address_not_allowed',
      });
    }
    await expect(resolvePublicAddress('missing.dev', r)).rejects.toMatchObject({
      reason: 'dns_failed',
    });
  });
});

describe('safeFetch (local server; test resolver maps names to 127.0.0.1)', () => {
  let server: http.Server;
  let port: number;
  const hits: string[] = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      hits.push(`${req.headers.host}${req.url}`);
      const url = req.url ?? '/';
      if (url === '/ok') {
        res.writeHead(200, { 'content-type': 'text/html' }).end('<h1>Portfolio</h1>');
      } else if (url === '/to-internal') {
        res.writeHead(302, { location: `http://internal.dev:${port}/secret` }).end();
      } else if (url === '/to-ip') {
        res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data' }).end();
      } else if (url === '/to-ok') {
        res.writeHead(301, { location: '/ok' }).end();
      } else if (url === '/loop') {
        res.writeHead(302, { location: '/loop' }).end();
      } else if (url === '/big') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('x'.repeat(5000));
      } else if (url === '/slow') {
        res.writeHead(200);
        res.write('partial');
        // never ends
      } else if (url === '/secret') {
        res.writeHead(200).end('INTERNAL SECRET');
      } else {
        res.writeHead(404).end();
      }
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  });

  // "public.dev" stands for a public site; "internal.dev" resolves to a private address.
  const resolver: Resolver = async (host) => {
    if (host === 'public.dev') return [{ address: '127.0.0.1', family: 4 }];
    if (host === 'internal.dev') return [{ address: '10.0.0.7', family: 4 }];
    throw new Error('ENOTFOUND');
  };
  const opts = () => ({
    resolver,
    // Treat our loopback test server as "public"; everything else uses the real policy.
    isAllowedAddress: (ip: string) => ip === '127.0.0.1' || isPublicAddress(ip),
    checkUrl: (u: URL) => {
      if (u.protocol !== 'http:' || u.username || u.password)
        throw new UrlNotAllowedError('scheme_not_allowed');
      if (/^\d+\.\d+\.\d+\.\d+$/.test(u.hostname))
        throw new UrlNotAllowedError('ip_literal_not_allowed');
    },
  });

  it('fetches through the pinned address', async () => {
    const res = await safeFetch(`http://public.dev:${port}/ok`, opts());
    expect(res.status).toBe(200);
    expect(res.body.toString()).toContain('Portfolio');
    expect(hits.at(-1)).toBe(`public.dev:${port}/ok`); // Host header kept, connection pinned
  });

  it('follows a same-site redirect after re-checking it', async () => {
    const res = await safeFetch(`http://public.dev:${port}/to-ok`, opts());
    expect(res.finalUrl).toBe(`http://public.dev:${port}/ok`);
  });

  it('re-checks DNS on redirects: a redirect to a private host is refused', async () => {
    const before = hits.length;
    await expect(safeFetch(`http://public.dev:${port}/to-internal`, opts())).rejects.toMatchObject({
      reason: 'address_not_allowed',
    });
    expect(hits.slice(before)).toEqual([`public.dev:${port}/to-internal`]); // never reached /secret
  });

  it('re-checks the URL policy on redirects: metadata IP literal is refused', async () => {
    await expect(safeFetch(`http://public.dev:${port}/to-ip`, opts())).rejects.toMatchObject({
      reason: 'ip_literal_not_allowed',
    });
  });

  it('limits redirects, size and time', async () => {
    await expect(
      safeFetch(`http://public.dev:${port}/loop`, { ...opts(), maxRedirects: 2 }),
    ).rejects.toEqual(new SafeFetchError('too_many_redirects'));
    await expect(
      safeFetch(`http://public.dev:${port}/big`, { ...opts(), maxBytes: 1000 }),
    ).rejects.toMatchObject({
      reason: 'fetch_too_large',
    });
    await expect(
      safeFetch(`http://public.dev:${port}/slow`, { ...opts(), timeoutMs: 300 }),
    ).rejects.toMatchObject({
      reason: 'fetch_timeout',
    });
  });

  it('with the default policy, loopback is refused before any connection', async () => {
    const before = hits.length;
    await expect(
      safeFetch(`http://public.dev:${port}/ok`, { ...opts(), isAllowedAddress: undefined }),
    ).rejects.toMatchObject({ reason: 'address_not_allowed' });
    expect(hits.length).toBe(before);
  });
});

describe('robots.txt', () => {
  const robots = `
User-agent: *
Disallow: /private
Allow: /private/public-page

User-agent: zuilt
Disallow: /no-zuilt
`;
  it('uses our group when present, else *', () => {
    expect(isAllowedByRobots(robots, '/no-zuilt/x')).toBe(false);
    expect(isAllowedByRobots(robots, '/private')).toBe(true); // zuilt group has no such rule
    const star =
      'User-agent: *\nDisallow: /private\nAllow: /private/public-page\nDisallow: /*.pdf$';
    expect(isAllowedByRobots(star, '/private/x')).toBe(false);
    expect(isAllowedByRobots(star, '/private/public-page')).toBe(true);
    expect(isAllowedByRobots(star, '/cv.pdf')).toBe(false);
    expect(isAllowedByRobots(star, '/cv.pdf?x=1')).toBe(true);
    expect(isAllowedByRobots('User-agent: *\nDisallow:', '/anything')).toBe(true);
    expect(isAllowedByRobots('User-agent: *\nDisallow: /', '/')).toBe(false);
  });
});

describe('fetchPortfolioPage (guarded pipeline around an adapter)', () => {
  const resolver: Resolver = async (host) => {
    if (host === 'ada.dev') return [{ address: '93.184.216.34', family: 4 }];
    if (host === 'rebind.dev') return [{ address: '192.168.0.10', family: 4 }];
    throw new Error('ENOTFOUND');
  };
  const page = {
    finalUrl: 'https://ada.dev/',
    title: 'Ada',
    text: 'Projects: Analytical Engine simulator in Rust.',
  };

  it('refuses private targets before calling the adapter', async () => {
    const adapter = new TestOnlyPortfolioAdapter(() => page);
    await expect(
      fetchPortfolioPage('https://rebind.dev/', { adapter, resolver }),
    ).rejects.toMatchObject({ reason: 'address_not_allowed' });
    await expect(
      fetchPortfolioPage('http://169.254.169.254/', { adapter, resolver }),
    ).rejects.toMatchObject({ reason: 'ip_literal_not_allowed' });
    expect(adapter.calls).toEqual([]);
  });

  it('reports not configured without touching the network', async () => {
    const adapter = new FirecrawlAdapter({
      apiKey: undefined,
      apiUrl: 'https://api.firecrawl.dev',
    });
    await expect(
      fetchPortfolioPage('https://ada.dev/', { adapter, resolver }),
    ).rejects.toMatchObject({
      reason: 'fetch_not_configured',
    });
  });
});

describe('fetchPortfolioPage with a local robots.txt server', () => {
  let server: http.Server;
  let port: number;
  let robotsStatus = 200;
  let robotsBody = 'User-agent: *\nAllow: /';
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      if (req.url === '/robots.txt')
        res.writeHead(robotsStatus, { 'content-type': 'text/plain' }).end(robotsBody);
      else res.writeHead(404).end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  });

  const resolver: Resolver = async (host) => {
    if (host === 'ada.dev') return [{ address: '93.184.216.34', family: 4 }];
    if (host === 'rebind.dev') return [{ address: '192.168.0.10', family: 4 }];
    throw new Error('ENOTFOUND');
  };
  // robots.txt for the page is served by the local test server (pinned to 127.0.0.1).
  const deps = (adapter: TestOnlyPortfolioAdapter) => ({
    adapter,
    resolver,
    robotsUrl: (page: URL) => `http://${page.hostname}:${port}/robots.txt`,
    robotsFetch: {
      resolver: async () => [{ address: '127.0.0.1', family: 4 as const }],
      isAllowedAddress: (ip: string) => ip === '127.0.0.1',
      checkUrl: () => undefined,
    },
  });
  const text = 'Projects: Analytical Engine simulator written in Rust.';

  it('fetches when robots allows and returns untrusted text', async () => {
    robotsStatus = 200;
    robotsBody = 'User-agent: *\nAllow: /';
    const adapter = new TestOnlyPortfolioAdapter(() => ({
      finalUrl: 'https://ada.dev/',
      title: 'Ada',
      text,
    }));
    const page = await fetchPortfolioPage('ada.dev', deps(adapter));
    expect(page).toMatchObject({ finalUrl: 'https://ada.dev/', text });
    expect(adapter.calls).toEqual(['https://ada.dev/']);
  });

  it('respects a robots.txt disallow (adapter never called)', async () => {
    robotsStatus = 200;
    robotsBody = 'User-agent: *\nDisallow: /';
    const adapter = new TestOnlyPortfolioAdapter(() => ({
      finalUrl: 'https://ada.dev/',
      title: null,
      text,
    }));
    await expect(fetchPortfolioPage('https://ada.dev/', deps(adapter))).rejects.toMatchObject({
      reason: 'blocked_by_robots',
    });
    expect(adapter.calls).toEqual([]);
  });

  it('treats robots 404 as allowed and 5xx as disallowed', async () => {
    const adapter = new TestOnlyPortfolioAdapter(() => ({
      finalUrl: 'https://ada.dev/',
      title: null,
      text,
    }));
    robotsStatus = 404;
    await expect(fetchPortfolioPage('https://ada.dev/', deps(adapter))).resolves.toMatchObject({
      text,
    });
    robotsStatus = 503;
    await expect(fetchPortfolioPage('https://ada.dev/', deps(adapter))).rejects.toMatchObject({
      reason: 'robots_unavailable',
    });
  });

  it('re-checks the final URL after the adapter’s redirects', async () => {
    robotsStatus = 404;
    const adapter = new TestOnlyPortfolioAdapter(() => ({
      finalUrl: 'https://rebind.dev/admin',
      title: null,
      text,
    }));
    await expect(fetchPortfolioPage('https://ada.dev/', deps(adapter))).rejects.toMatchObject({
      reason: 'redirect_not_allowed',
    });
    const toIp = new TestOnlyPortfolioAdapter(() => ({
      finalUrl: 'http://169.254.169.254/',
      title: null,
      text,
    }));
    await expect(fetchPortfolioPage('https://ada.dev/', deps(toIp))).rejects.toMatchObject({
      reason: 'redirect_not_allowed',
    });
  });

  it('refuses empty pages', async () => {
    robotsStatus = 404;
    const adapter = new TestOnlyPortfolioAdapter(() => ({
      finalUrl: 'https://ada.dev/',
      title: null,
      text: '  ',
    }));
    await expect(fetchPortfolioPage('https://ada.dev/', deps(adapter))).rejects.toMatchObject({
      reason: 'page_empty',
    });
  });
});

describe('FirecrawlAdapter (injected fetch — no live call)', () => {
  const key = 'fc-test-key-not-real';
  it('posts a scrape request and maps the answer', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const adapter = new FirecrawlAdapter({
      apiKey: key,
      apiUrl: 'https://api.firecrawl.dev/',
      fetch: async (url, init) => {
        calls.push({ url, init });
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              markdown: '# Ada',
              metadata: { title: 'Ada', url: 'https://ada.dev/home', statusCode: 200 },
            },
          }),
          { status: 200 },
        );
      },
    });
    const page = await adapter.fetchPage('https://ada.dev/', AbortSignal.timeout(5000));
    expect(page).toEqual({ finalUrl: 'https://ada.dev/home', title: 'Ada', text: '# Ada' });
    expect(calls[0]!.url).toBe('https://api.firecrawl.dev/v1/scrape');
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe(`Bearer ${key}`);
    expect(JSON.parse(String(calls[0]!.init.body))).toMatchObject({
      url: 'https://ada.dev/',
      formats: ['markdown'],
    });
    expect(JSON.stringify(adapter)).not.toContain(key);
  });

  it('maps failures to stable reasons', async () => {
    const make = (res: () => Response) =>
      new FirecrawlAdapter({
        apiKey: key,
        apiUrl: 'https://api.firecrawl.dev',
        fetch: async () => res(),
      });
    const sig = () => AbortSignal.timeout(5000);
    await expect(
      make(() => new Response('', { status: 429 })).fetchPage('https://ada.dev/', sig()),
    ).rejects.toMatchObject({
      reason: 'fetch_rate_limited',
    });
    await expect(
      make(
        () =>
          new Response(JSON.stringify({ success: true, data: { metadata: { statusCode: 404 } } })),
      ).fetchPage('https://ada.dev/', sig()),
    ).rejects.toMatchObject({ reason: 'page_not_found' });
    await expect(
      make(() => new Response('nope')).fetchPage('https://ada.dev/', sig()),
    ).rejects.toMatchObject({
      reason: 'fetch_failed',
    });
  });
});
