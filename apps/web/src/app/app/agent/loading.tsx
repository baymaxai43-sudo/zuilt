import { StatusLine } from '@/components/agent';

/** Shown while a chat opens. */
export default function AgentLoading() {
  return (
    <div className="flex flex-1 items-center justify-center p-6">
      <StatusLine text="Opening chat…" />
    </div>
  );
}
