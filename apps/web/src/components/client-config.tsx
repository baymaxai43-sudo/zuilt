'use client';

import { useEffect } from 'react';
import { configureClient, type ClientConfigValue } from '@/lib/client/config';

/** Makes the runtime client configuration available to browser code (lib/client/api.ts). */
export function ClientConfig({ value }: { value: ClientConfigValue }) {
  configureClient(value);
  useEffect(() => warmBackend(value.apiUrl), [value.apiUrl]);
  return null;
}

let warmed = false;

/**
 * Wake the backend as soon as any page opens (landing, sign-in, app), so it is up by the
 * time the member signs in or sends a message. One cheap GET /health per page load;
 * failures are ignored.
 */
export function warmBackend(apiUrl: string | null | undefined, fetcher: typeof fetch = fetch) {
  if (warmed || !apiUrl) return;
  warmed = true;
  void fetcher(new URL('/health', apiUrl).toString(), {
    mode: 'no-cors',
    cache: 'no-store',
    credentials: 'omit',
  }).catch(() => undefined);
}
