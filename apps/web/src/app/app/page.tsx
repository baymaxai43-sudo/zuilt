import type { Route } from 'next';
import { redirect } from 'next/navigation';

/** The app opens on the chat (next.config.ts redirects /app too; this is the fallback). */
export default function AppIndex() {
  redirect('/app/agent' as Route);
}
