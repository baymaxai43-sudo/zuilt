import { isAppError } from '@zuilt/errors';
import { safeNextPath } from '@/lib/auth/redirects';
import type { EmailOtpType } from '@/lib/auth/types';
import { CookieJar } from '@/lib/http/cookies';
import type { WebServices } from './services';

/**
 * Handlers for the links in Supabase Auth emails (sign-up confirmation etc.).
 *
 *  - /auth/callback?code=...&next=...                 PKCE code exchange (default template)
 *  - /auth/confirm?token_hash=...&type=...&next=...   token-hash template (works across devices)
 *
 * Both set the session cookies and redirect to a same-site `next` path, or to
 * /login?error=link_invalid when the link is invalid/expired. Nothing about the
 * failure beyond that is shown.
 */

const OTP_TYPES: readonly EmailOtpType[] = [
  'signup',
  'invite',
  'magiclink',
  'recovery',
  'email_change',
  'email',
];

function redirect(to: string, request: Request, jar: CookieJar): Response {
  const response = new Response(null, {
    status: 303,
    headers: { location: new URL(to, request.url).toString(), 'cache-control': 'no-store' },
  });
  jar.applyTo(response.headers);
  return response;
}

export function createAuthLinkHandlers(services: WebServices) {
  async function handle(request: Request, run: (jar: CookieJar) => Promise<void>) {
    const url = new URL(request.url);
    const next = safeNextPath(url.searchParams.get('next'));
    const jar = CookieJar.fromRequest(request);
    try {
      await run(jar);
      return redirect(next, request, jar);
    } catch (error) {
      services.logger().warn('auth link failed', {
        path: url.pathname,
        code: isAppError(error) ? error.code : 'INTERNAL_ERROR',
        err: error,
      });
      return redirect(`/login?error=link_invalid`, request, jar);
    }
  }

  return {
    callback: (request: Request) =>
      handle(request, async (jar) => {
        const code = new URL(request.url).searchParams.get('code');
        if (!code) throw new Error('missing code');
        await services.auth(jar).exchangeCodeForSession(code);
      }),

    confirm: (request: Request) =>
      handle(request, async (jar) => {
        const params = new URL(request.url).searchParams;
        const tokenHash = params.get('token_hash');
        const type = params.get('type') as EmailOtpType | null;
        if (!tokenHash || !type || !OTP_TYPES.includes(type)) throw new Error('invalid link');
        await services.auth(jar).verifyEmailOtp(tokenHash, type);
      }),
  };
}
