'use client';

import { useRouter } from 'next/navigation';
import { api } from '@/lib/client/api';
import { CvUploadForm, type Capabilities } from './cv-library';

/** Onboarding: upload a CV, then finish the step as "uploaded". */
export function OnboardingCvUpload({
  workspaceId,
  capabilities,
}: {
  workspaceId: string;
  capabilities: Capabilities;
}) {
  const router = useRouter();
  return (
    <CvUploadForm
      workspaceId={workspaceId}
      capabilities={capabilities}
      compact
      onDone={async () => {
        const res = await api('/api/onboarding/cv', { body: { action: 'uploaded' } });
        if (res.ok) router.replace('/app/profile');
      }}
    />
  );
}
