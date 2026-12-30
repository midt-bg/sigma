// @vitest-environment jsdom
// Where the assistant is on and off in the application: what the root loader tells the page, /assistant and the
// endpoint, all by the same check.
import { act, type ComponentType } from 'react';
import { createRoot } from 'react-dom/client';
import { createRoutesStub } from 'react-router';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeD1 } from '@sigma/test-support';

import { memoryBucket } from '../lib/assistant/fixtures/memory-bucket';
import App, { loader as rootLoader } from '../root';
import * as route from './assistant';
import { action as chat } from './assistant.chat';
import { loader as sitemap } from './sitemap-pages';

// Vitest leaves a style sheet's address empty, and React complains about an empty href.
vi.mock('../app.css?url', () => ({ default: '/app.css' }));
vi.mock('../styles/assistant.css?url&no-inline', () => ({ default: '/assistant.css' }));

const ON = {
  BGGPT_API_KEY: 'test-key',
  BGGPT_DAILY_CALLS: '100',
  REPORTS: memoryBucket().bucket,
};
const OFF = [
  {},
  ...Object.keys(ON).map((name) => ({ ...ON, [name]: undefined })),
  { ...ON, BGGPT_DAILY_CALLS: '0' },
  { ...ON, BGGPT_RATE_LIMIT_RPM: 'many' },
  { ...ON, MAX_STEPS: 'many' },
];
const args = (env: object, url = 'https://dev.example.org/assistant', init?: RequestInit) =>
  ({
    request: new Request(url, init),
    params: {},
    context: {
      cloudflare: { env: { DB: fakeD1([{ when: 'FROM home_totals', first: null }]).db, ...env } },
    },
  }) as never;

// The parts of the assistant that load on demand, ready before they are drawn.
beforeAll(async () => {
  await import('../components/assistant/AssistantDock');
  await import('../components/assistant/AssistantPage');
});
beforeEach(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the root of the site', () => {
  it('says that the assistant is on, and nothing about what is missing or set', async () => {
    const plain = await rootLoader(args({}));
    expect(Object.keys(plain)).not.toContain('assistant');
    for (const env of OFF) expect(await rootLoader(args(env))).toEqual(plain);
    expect(await rootLoader(args(ON))).toEqual({ ...plain, assistant: true });
  });

  it('shows the button only when the assistant is on', async () => {
    window.matchMedia = vi.fn().mockReturnValue({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    });
    for (const env of [{}, ON]) {
      const container = document.body.appendChild(document.createElement('div'));
      const Stub = createRoutesStub([
        { id: 'root', path: '/', Component: App as ComponentType, HydrateFallback: () => null },
      ]);
      const root = createRoot(container);
      const loaderData = { root: await rootLoader(args(env)) };
      await act(async () => root.render(<Stub hydrationData={{ loaderData }} />));
      expect(container.querySelector('.scroll-to-top')).not.toBeNull();
      if (env === ON)
        await vi.waitFor(() =>
          expect(container.querySelector('.assistant-dock-button')).not.toBeNull(),
        );
      else expect(container.innerHTML).not.toContain('assistant');
      await act(async () => root.unmount());
      container.remove();
    }
  });
});

describe('/assistant', () => {
  it('is a 404 where the assistant is off', () => {
    for (const env of OFF)
      expect(() => route.loader(args(env))).toThrow(expect.objectContaining({ status: 404 }));
    expect(route.loader(args(ON))).toBeNull();
  });

  it('stays out of the search engines and of every cache', async () => {
    expect(route.headers()).toEqual({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' });
    expect(route.meta()).toContainEqual({ name: 'robots', content: 'noindex' });
    const response = (await sitemap(args(ON))) as Response;
    const xml = await response.text();
    expect(xml).toContain('/methodology</loc>');
    expect(xml).not.toContain('/assistant');
  });

  it('draws the page', async () => {
    const container = document.body.appendChild(document.createElement('div'));
    const Stub = createRoutesStub([{ path: '/', Component: route.default }]);
    const root = createRoot(container);
    await act(async () => root.render(<Stub />));
    await vi.waitFor(() => expect(container.querySelector('h1')?.textContent).toBe('Асистент'));
    await act(async () => root.unmount());
    container.remove();
  });

  it('is off together with its endpoint', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const env of OFF) {
      const response = await chat(
        args(env, 'https://dev.example.org/assistant/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            messages: [{ role: 'user', parts: [{ type: 'text', text: 'x' }] }],
          }),
        }),
      );
      expect(response.status).toBe(503);
    }
  });
});
