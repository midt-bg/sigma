import { lazy } from 'react';
import type { Route } from './+types/assistant';
import { assistantDemoEnabled } from '../lib/assistant-demo/flag';

// A chunk of its own: without the demo this address is a 404 and its code is never downloaded.
const AssistantDemoPage = lazy(() => import('../components/assistant-demo/AssistantDemoPage'));

export function loader({ context, request }: Route.LoaderArgs) {
  if (!assistantDemoEnabled(context.cloudflare.env, request))
    throw new Response('Not Found', { status: 404 });
  return null;
}

export function meta() {
  return [{ title: 'Асистент (демо) — СИГМА' }, { name: 'robots', content: 'noindex' }];
}

export const headers = () => ({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' });

export default function Assistant() {
  return <AssistantDemoPage />;
}
