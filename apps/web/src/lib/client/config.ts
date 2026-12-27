/**
 * Runtime configuration for browser code: where the backend API is, and the public
 * Supabase settings used to read the signed-in user's access token. The root layout
 * (a Server Component) reads it from the validated web env at request time and hands
 * it to <ClientConfig>, so nothing depends on build-time inlining of NEXT_PUBLIC_*.
 */
export interface ClientConfigValue {
  /** Backend API base URL on Rumpty, e.g. https://api.example.com (no trailing slash). */
  apiUrl: string;
  supabaseUrl: string | null;
  supabaseAnonKey: string | null;
}

let current: ClientConfigValue | null = null;

export function configureClient(value: ClientConfigValue): void {
  current = { ...value, apiUrl: value.apiUrl.replace(/\/+$/, '') };
}

export function clientConfig(): ClientConfigValue | null {
  return current;
}
