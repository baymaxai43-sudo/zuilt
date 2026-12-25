import { createServerClient } from '@supabase/ssr';
import { NextResponse, type NextRequest } from 'next/server';
import { loadPublicEnv } from '@zuilt/config';
import { isProtectedPath, loginPath } from '@/lib/auth/redirects';

/**
 * Next.js proxy (formerly "middleware").
 *
 * 1. Keeps the Supabase session fresh: refreshed tokens are written to both the
 *    forwarded request and the response, as @supabase/ssr requires, so Server
 *    Components (which cannot set cookies) see a valid session.
 * 2. Fast-path redirect of signed-out visitors away from /app and /onboarding.
 *
 * This is NOT the authorization boundary: every protected page and API route
 * verifies the user (auth.getUser) and workspace membership server-side, and
 * Postgres RLS enforces isolation underneath.
 */
export async function proxy(request: NextRequest) {
  let response = NextResponse.next({ request });

  // Read at runtime (not inlined at build time), validated like the rest of the env.
  let url: string | undefined;
  let anonKey: string | undefined;
  try {
    ({ NEXT_PUBLIC_SUPABASE_URL: url, NEXT_PUBLIC_SUPABASE_ANON_KEY: anonKey } = loadPublicEnv(
      process.env,
    ));
  } catch {
    return response; // invalid config: the server logs it at boot; pages show a notice
  }
  if (!url || !anonKey) return response; // pages explain that sign-in is not configured

  const supabase = createServerClient(url, anonKey, {
    cookies: {
      getAll: () => request.cookies.getAll(),
      setAll(cookiesToSet, headers) {
        for (const { name, value } of cookiesToSet) request.cookies.set(name, value);
        response = NextResponse.next({ request });
        for (const { name, value, options } of cookiesToSet) {
          response.cookies.set(name, value, options);
        }
        for (const [key, value] of Object.entries(headers)) response.headers.set(key, value);
      },
    },
  });

  let signedIn = false;
  try {
    // Verifies the JWT (locally with asymmetric keys, else via the Auth server) and
    // refreshes an expired session. Do not run code between client creation and this call.
    const { data } = await supabase.auth.getClaims();
    signedIn = Boolean(data?.claims?.sub);
  } catch {
    signedIn = false;
  }

  if (!signedIn && isProtectedPath(request.nextUrl.pathname)) {
    const target = `${request.nextUrl.pathname}${request.nextUrl.search}`;
    const redirect = NextResponse.redirect(new URL(loginPath(target), request.url));
    // Keep any cookie changes (e.g. a cleared, invalid session).
    for (const cookie of response.cookies.getAll()) redirect.cookies.set(cookie);
    return redirect;
  }
  return response;
}

export const config = {
  // Skip static assets, images, health checks and API routes (APIs verify the session themselves).
  matcher: [
    '/((?!_next/static|_next/image|favicon.ico|api/|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico)$).*)',
  ],
};
