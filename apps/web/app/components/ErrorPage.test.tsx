// @vitest-environment jsdom
// The root error boundary renders a 404/500 inside the site chrome. The accessibility widget is part
// of that chrome: without it a saved contrast theme, font size or text-only mode was dropped on exactly
// the page where something went wrong.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createRoutesStub, UNSAFE_ErrorResponseImpl as ErrorResponseImpl } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { rateLimitAggregationRoute } from '../../workers/aggregation-rate-limit';
import { ErrorPage } from './ErrorPage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let el: HTMLDivElement;
let root: Root;
beforeEach(() => {
  window.matchMedia = vi.fn().mockReturnValue({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  el = document.body.appendChild(document.createElement('div'));
  root = createRoot(el);
});
afterEach(() => {
  act(() => root.unmount());
  el.remove();
  vi.unstubAllGlobals();
});

async function render(error: unknown) {
  const Stub = createRoutesStub([{ path: '/', Component: () => <ErrorPage error={error} /> }]);
  await act(async () => root.render(<Stub />));
  return el;
}

it('keeps the accessibility widget and the scroll-to-top button on an error page', async () => {
  const accessibility = vi.fn();
  vi.stubGlobal('accessibility', accessibility);
  const c = await render({ status: 404, statusText: 'Not Found', internal: false, data: '' });
  expect(c.querySelector('main h1')!.textContent).toBe('Страницата не е намерена');
  expect(c.querySelector('.scroll-to-top')).not.toBeNull();
  expect(accessibility).toHaveBeenCalledWith(
    expect.objectContaining({ navSelector: '.site-nav', mainSelector: 'main' }),
  );
});

// Over the limit the worker answers before React Router. Both ways in say the same: too many, and when to try again
// (#487, #486).
it.each(['/flows', '/contracts'])(
  'tells a refused visitor of %s when to try again, on a transition and on a direct visit',
  async (path) => {
    const refuse = async (address: string, accept: string) => {
      const request = new Request(`http://local${address}`, { headers: { Accept: accept } });
      const limiter = { limit: async () => ({ success: false }) } as RateLimit;
      const response = (await rateLimitAggregationRoute(
        request,
        { AGG_RATE_LIMITER: limiter },
        true,
      ))!;
      expect(response.status).toBe(429);
      // A minute, which is what the words below say.
      expect(response.headers.get('Retry-After')).toBe('60');
      return response;
    };
    const wait = 'Твърде много отворени страници за кратко време. Опитай пак след минута.';

    // What React Router makes of a refused `.data` request: the status and the text, without the headers.
    const data = await refuse(`${path}.data?sector=45&year=2026`, '*/*');
    const c = await render(new ErrorResponseImpl(data.status, data.statusText, await data.text()));
    expect(c.querySelector('main h1')!.textContent).toBe('Твърде много заявки');
    expect(c.querySelector('main .lede')!.textContent).toBe(wait);

    const page = new DOMParser().parseFromString(
      await (await refuse(path, 'text/html')).text(),
      'text/html',
    );
    expect(page.querySelector('main h1')!.textContent).toBe('Твърде много заявки');
    expect(page.querySelector('main')!.textContent).toContain(wait);
  },
);

it('shows the stack of an unexpected error in development', async () => {
  const c = await render(new Error('счупено'));
  expect(c.querySelector('.error-stack')!.textContent).toContain('счупено');
});
