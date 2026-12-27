import { ChatSkeleton } from '@/components/agent';

/** Shown while the agent chat (new or an existing thread) loads. */
export default function AgentLoading() {
  return <ChatSkeleton />;
}
