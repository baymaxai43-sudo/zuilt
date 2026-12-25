import { NotFoundError } from '@zuilt/errors';
import { createApiRoute } from '@/lib/api/handler';
import { serverLogger } from '@/lib/server/runtime';

export const dynamic = 'force-dynamic';

/** Unknown /api/* paths answer with the standard error envelope instead of an HTML 404. */
const notFound = createApiRoute(serverLogger, async () => {
  throw new NotFoundError('No API route matches this path.');
});

export {
  notFound as GET,
  notFound as POST,
  notFound as PUT,
  notFound as PATCH,
  notFound as DELETE,
};
