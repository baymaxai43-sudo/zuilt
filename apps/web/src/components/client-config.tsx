'use client';

import { configureClient, type ClientConfigValue } from '@/lib/client/config';

/** Makes the runtime client configuration available to browser code (lib/client/api.ts). */
export function ClientConfig({ value }: { value: ClientConfigValue }) {
  configureClient(value);
  return null;
}
