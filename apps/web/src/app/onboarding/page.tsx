import { redirect } from 'next/navigation';
import { nextStepFor, requireSignedIn } from '@/lib/server/viewer';

export const dynamic = 'force-dynamic';

/** Onboarding router: sends the user to the first step they have not completed. */
export default async function OnboardingIndex() {
  const viewer = await requireSignedIn('/onboarding');
  redirect(nextStepFor(viewer));
}
