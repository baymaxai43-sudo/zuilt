/**
 * @zuilt/api — the ZUILT backend HTTP API, served on Rumpty by apps/worker.
 *
 * Framework-free: route handlers take a Web `Request` and return a `Response`; the
 * node:http adapter (server.ts) serves them. The web app (Vercel) calls it with the
 * user's Supabase access token as a bearer token.
 */
export { createApiApp, createDefaultApiApp } from './app';
export { createRouter, API_ROUTES, type HttpMethod } from './router';
export { withCors, CORS_ALLOWED_HEADERS, CORS_ALLOWED_METHODS, CORS_EXPOSED_HEADERS } from './cors';
export { startApiServer, createNodeListener, parsePort, MAX_BODY_BYTES } from './server';
export {
  createApiRoute,
  readJson,
  assertAllowedOrigin,
  type ApiContext,
  type RouteHandler,
} from './handler';
export { buildHealthReport, defaultHealthDeps, type HealthDeps, type HealthReport } from './health';
export {
  createBearerAuthGateway,
  bearerToken,
  supabaseTokenVerifier,
  type AuthGateway,
  type SessionUser,
  type TokenVerifier,
} from './auth';
export {
  ACTIVE_WORKSPACE_REQUEST_HEADER,
  ACTIVE_WORKSPACE_RESPONSE_HEADER,
  WorkspaceHint,
  resolveActiveWorkspace,
} from './session';
export { createRoutes, type Routes } from './routes/routes';
export { defaultServices, identityAdaptersFromEnv, type ApiServices } from './services';
