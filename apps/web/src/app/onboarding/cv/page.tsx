import type { Route } from 'next';
import { redirect } from 'next/navigation';
import { backendData } from '@/lib/server/backend';
import { nextStepFor, requireSignedIn } from '@/lib/server/viewer';

export const dynamic = 'force-dynamic';

/**
 * The separate CV step is gone (one-flow chat, 2026-12-29): a CV is attached in the chat.
 * Anyone who still lands here has the step marked done and goes straight to the chat.
 */
export default async function CvStep() {
  const viewer = await requireSignedIn('/onboarding/cv');
  if (viewer.account.needsWorkspace || !viewer.active) redirect(nextStepFor(viewer));
  if (viewer.account.needsOnboarding) {
    await backendData('/api/onboarding/cv', { body: { action: 'skip' } });
  }
  redirect('/app/agent' as Route);
}
