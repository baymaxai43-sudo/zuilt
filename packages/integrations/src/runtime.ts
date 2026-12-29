import { gmailConfiguration, type ServerEnv } from '@zuilt/config';
import { TokenCipher } from './crypto';
import { GmailClient } from './gmail';
import { GoogleOAuthClient } from './google-oauth';

/**
 * Everything the Gmail integration needs at runtime, built from the environment in one
 * place (spec §12: one integration framework, not provider code scattered around). Null
 * when GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET / GOOGLE_OAUTH_REDIRECT_URI / ENCRYPTION_KEY
 * are missing or unusable: the integration then reports "not configured".
 */
export interface GmailRuntime {
  oauth: GoogleOAuthClient;
  client: GmailClient;
  cipher: TokenCipher;
}

export function gmailRuntimeFromEnv(
  env: ServerEnv,
  opts: { fetch?: typeof fetch } = {},
): GmailRuntime | null {
  const config = gmailConfiguration(env);
  if (config.status !== 'configured') return null;
  return {
    oauth: new GoogleOAuthClient({
      clientId: config.clientId,
      clientSecret: config.clientSecret,
      redirectUri: config.redirectUri,
      fetch: opts.fetch,
    }),
    client: new GmailClient({ fetch: opts.fetch }),
    cipher: new TokenCipher(config.encryptionKey),
  };
}
