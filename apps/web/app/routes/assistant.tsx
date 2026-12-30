import { lazy } from 'react';
import type { Route } from './+types/assistant';
import { isAssistantProvisioned } from '../lib/assistant/provisioning';

// A chunk of its own: where the assistant is off this address is a 404 and its code is never downloaded.
const AssistantPage = lazy(() => import('../components/assistant/AssistantPage'));

export function loader({ context }: Route.LoaderArgs) {
  if (!isAssistantProvisioned(context.cloudflare.env))
    throw new Response('Not Found', { status: 404 });
  return null;
}

export function meta() {
  return [{ title: 'Асистент — СИГМА' }, { name: 'robots', content: 'noindex' }];
}

export const headers = () => ({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' });

export default function Assistant() {
  return <AssistantPage />;
}
