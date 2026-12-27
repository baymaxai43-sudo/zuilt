import 'server-only';
import { createAuthRoutes } from './auth-routes';
import { defaultServices } from './services';

/** The web app's own routes bound to the real services (Supabase Auth cookies). */
export const routes = createAuthRoutes(defaultServices);
