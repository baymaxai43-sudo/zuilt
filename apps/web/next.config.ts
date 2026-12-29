import type { NextConfig } from 'next';
import { REMOVED_PAGES } from './src/lib/navigation';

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
  // Pages removed in the one-flow chat upgrade: old links land in the chat.
  async redirects() {
    return [
      { source: '/app', destination: '/app/agent', permanent: false },
      ...REMOVED_PAGES.map((p) => ({ ...p, permanent: false })),
    ];
  },
  async headers() {
    return [{ source: '/:path*', headers: securityHeaders }];
  },
};

export default nextConfig;
