import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import { APP_DESCRIPTION, APP_NAME, getWebEnv } from '@zuilt/config';
import { ClientConfig } from '@/components/client-config';
import type { ClientConfigValue } from '@/lib/client/config';
import './globals.css';

export const metadata: Metadata = {
  title: { default: APP_NAME, template: `%s · ${APP_NAME}` },
  description: APP_DESCRIPTION,
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
};

/** Public, browser-safe settings for lib/client/api.ts (never secrets). */
function clientConfigValue(): ClientConfigValue | null {
  try {
    const env = getWebEnv();
    return {
      apiUrl: env.NEXT_PUBLIC_API_URL,
      supabaseUrl: env.NEXT_PUBLIC_SUPABASE_URL ?? null,
      supabaseAnonKey: env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? null,
    };
  } catch {
    return null; // invalid env: logged at boot (instrumentation-node.ts)
  }
}

export default function RootLayout({ children }: { children: ReactNode }) {
  const config = clientConfigValue();
  return (
    <html lang="en">
      <body className="min-h-dvh">
        {config ? <ClientConfig value={config} /> : null}
        {children}
      </body>
    </html>
  );
}
