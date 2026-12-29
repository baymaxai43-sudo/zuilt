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
  // Workspace packages ship TypeScript source; Next compiles them. The web app only
  // imports their types and pure modules (lint-enforced); data comes from the backend API.
  transpilePackages: [
    '@zuilt/agent',
    '@zuilt/applications',
    '@zuilt/campaigns',
    '@zuilt/config',
    '@zuilt/errors',
    '@zuilt/logger',
    '@zuilt/workspaces',
    '@zuilt/identity',
    '@zuilt/opportunities',
    '@zuilt/integrations',
  ],
  typedRoutes: true,
  async headers() {
    return [{ source: '/:path*', headers: securityHeaders }];
  },
};

export default nextConfig;
