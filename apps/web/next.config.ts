import type { NextConfig } from 'next';

const securityHeaders = [
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
];

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // Workspace packages ship TypeScript source; Next compiles them.
  transpilePackages: [
    '@zuilt/agent',
    '@zuilt/campaigns',
    '@zuilt/config',
    '@zuilt/errors',
    '@zuilt/logger',
    '@zuilt/db',
    '@zuilt/ai',
    '@zuilt/workspaces',
    '@zuilt/identity',
    '@zuilt/opportunities',
  ],
  // Native-ish Node driver: keep it out of the server bundle.
  serverExternalPackages: ['postgres', 'unpdf'],
  typedRoutes: true,
  async headers() {
    return [{ source: '/:path*', headers: securityHeaders }];
  },
};

export default nextConfig;
