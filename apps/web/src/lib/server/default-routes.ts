import 'server-only';
import { createRoutes } from './routes';
import { defaultServices } from './services';

/** Route handlers bound to the real services (Supabase Auth + DATABASE_URL). */
export const routes = createRoutes(defaultServices);
