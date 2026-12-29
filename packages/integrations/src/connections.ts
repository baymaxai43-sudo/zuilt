import { withUserContext, type Sql, type UserActor } from '@zuilt/db';
import { requireMembership } from '@zuilt/workspaces';
import { refreshTokenAad, TokenDecryptError, verifierAad } from './crypto';
import { integrationError, mapIntegrationDbErrors } from './errors';
import { createOAuthState, createPkcePair, GoogleOAuthError, sha256Hex } from './google-oauth';
import type { GmailIntegrationView } from './model';
import type { GmailRuntime } from './runtime';

/**
 * Member-facing Gmail connection (spec §12: connection status, permission management,
 * revocation). Reads and member writes run under RLS as the member; the OAuth callback and
 * credential reads run on the backend's own connection (worker-only functions), because the
 * callback has no session and credentials are never readable by API roles.
 */

const iso = (v: Date | string | null | undefined) =>
  v === null || v === undefined ? null : new Date(v).toISOString();

interface ConnectionRow {
  status: 'connected' | 'reconnect_required' | 'disconnected';
  scopes: string[];
  connected_at: Date | null;
  last_used_at: Date | null;
  disconnected_at: Date | null;
}

export async function getGmailIntegration(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  runtime: GmailRuntime | null,
): Promise<GmailIntegrationView> {
  await requireMembership(sql, actor, workspaceId);
  const [row] = await withUserContext(
    sql,
    actor,
    (tx) => tx<ConnectionRow[]>`
    select status, scopes, connected_at, last_used_at, disconnected_at
    from public.integration_connections
    where workspace_id = ${workspaceId} and user_id = ${actor.userId} and provider = 'gmail'`,
  );
  const status: GmailIntegrationView['status'] = !runtime
    ? 'not_configured'
    : !row || row.status === 'disconnected'
      ? 'not_connected'
      : row.status;
  return {
    provider: 'gmail',
    configured: runtime !== null,
    status,
    scopes: row && row.status !== 'disconnected' ? row.scopes : [],
    connectedAt: row && row.status !== 'disconnected' ? iso(row.connected_at) : null,
    lastUsedAt: row ? iso(row.last_used_at) : null,
    disconnectedAt: row ? iso(row.disconnected_at) : null,
  };
}

/** Start connecting: returns Google's consent URL (state + PKCE S256, 10 minute expiry). */
export async function startGmailConnection(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  runtime: GmailRuntime | null,
): Promise<{ authorizationUrl: string; expiresAt: string }> {
  if (!runtime) throw integrationError('gmail_not_configured');
  await requireMembership(sql, actor, workspaceId);
  const state = createOAuthState();
  const stateHash = sha256Hex(state);
  const pkce = createPkcePair();
  const verifierCiphertext = runtime.cipher.encrypt(pkce.verifier, verifierAad('gmail', stateHash));
  const [row] = await mapIntegrationDbErrors(
    withUserContext(
      sql,
      actor,
      (tx) => tx<{ expires_at: Date }[]>`
      select private.begin_integration_oauth(${workspaceId}, 'gmail', ${stateHash},
        ${verifierCiphertext}) as expires_at`,
    ),
  );
  return {
    authorizationUrl: runtime.oauth.authorizationUrl(state, pkce.challenge),
    expiresAt: iso(row!.expires_at)!,
  };
}

export type CallbackResult =
  | { result: 'connected'; workspaceId: string }
  | {
      result: 'error';
      reason:
        'not_configured' | 'invalid_state' | 'access_denied' | 'scope_missing' | 'exchange_failed';
    };

/**
 * The OAuth callback (no session: the single-use state proves who started it). Consumes the
 * state first, so a replayed or forged callback does nothing.
 */
export async function completeGmailConnection(
  sql: Sql,
  runtime: GmailRuntime | null,
  params: { state: string | null; code: string | null; error: string | null },
): Promise<CallbackResult> {
  if (!runtime) return { result: 'error', reason: 'not_configured' };
  const state = params.state ?? '';
  if (!/^[A-Za-z0-9_-]{20,200}$/.test(state)) return { result: 'error', reason: 'invalid_state' };
  const stateHash = sha256Hex(state);
  const [pending] = await sql<
    { workspace_id: string; user_id: string; provider: string; code_verifier_ciphertext: string }[]
  >`select * from private.consume_integration_oauth_state(${stateHash})`;
  if (!pending) return { result: 'error', reason: 'invalid_state' };
  if (params.error) return { result: 'error', reason: 'access_denied' };
  const code = params.code ?? '';
  if (code.length < 4 || code.length > 2048) return { result: 'error', reason: 'exchange_failed' };
  let verifier: string;
  try {
    verifier = runtime.cipher.decrypt(
      pending.code_verifier_ciphertext,
      verifierAad('gmail', stateHash),
    );
  } catch (error) {
    if (error instanceof TokenDecryptError) return { result: 'error', reason: 'invalid_state' };
    throw error;
  }
  let grant;
  try {
    grant = await runtime.oauth.exchangeCode(code, verifier);
  } catch (error) {
    if (error instanceof GoogleOAuthError) {
      return {
        result: 'error',
        reason:
          error.reason === 'scope_missing'
            ? 'scope_missing'
            : error.reason === 'access_denied'
              ? 'access_denied'
              : 'exchange_failed',
      };
    }
    throw error;
  }
  const ciphertext = runtime.cipher.encrypt(
    grant.refreshToken,
    refreshTokenAad('gmail', pending.workspace_id, pending.user_id),
  );
  await mapIntegrationDbErrors(sql`
    select private.save_integration_connection(${pending.workspace_id}, ${pending.user_id}, 'gmail',
      ${grant.scopes}::text[], ${ciphertext}, ${runtime.cipher.version}::smallint)`);
  return { result: 'connected', workspaceId: pending.workspace_id };
}

/** Disconnect: revoke the grant at Google (best effort), then delete the stored token. */
export async function disconnectGmail(
  sql: Sql,
  actor: UserActor,
  workspaceId: string,
  runtime: GmailRuntime | null,
): Promise<{ gmail: GmailIntegrationView; revoke: 'revoked' | 'failed' | 'not_attempted' }> {
  await requireMembership(sql, actor, workspaceId);
  const [credential] = await sql<{ refresh_token_ciphertext: string; status: string }[]>`
    select * from private.integration_credential_for(${workspaceId}, ${actor.userId}, 'gmail')`;
  let revoke: 'revoked' | 'failed' | 'not_attempted' = 'not_attempted';
  if (credential && runtime) {
    try {
      const token = runtime.cipher.decrypt(
        credential.refresh_token_ciphertext,
        refreshTokenAad('gmail', workspaceId, actor.userId),
      );
      revoke = await runtime.oauth.revoke(token);
    } catch (error) {
      if (!(error instanceof TokenDecryptError)) throw error;
      revoke = 'not_attempted';
    }
  }
  await mapIntegrationDbErrors(
    withUserContext(
      sql,
      actor,
      (tx) => tx`
      select private.disconnect_integration(${workspaceId}, 'gmail', ${revoke})`,
    ),
  );
  return { gmail: await getGmailIntegration(sql, actor, workspaceId, runtime), revoke };
}
