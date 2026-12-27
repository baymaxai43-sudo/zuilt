import { withCors } from './cors';
import type { RouteHandler } from './handler';
import { defaultHealthDeps, type HealthDeps } from './health';
import { createRouter } from './router';
import { createRoutes } from './routes/routes';
import { defaultServices, type ApiServices } from './services';

/** The full backend API: CORS around the router around the route handlers. */
export function createApiApp(services: ApiServices, health?: HealthDeps): RouteHandler {
  const router = createRouter({ services, routes: createRoutes(services), health });
  return withCors(router, () => services.allowedOrigins());
}

/** The API bound to the real services (Supabase Auth, DATABASE_URL, providers). */
export function createDefaultApiApp(): RouteHandler {
  return createApiApp(defaultServices, defaultHealthDeps);
}
