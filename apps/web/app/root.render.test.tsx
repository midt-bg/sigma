// @vitest-environment jsdom
// The document as the server sends it, taken over by React as in the browser. The server knows the nonce of the
// response and the browser does not, so anything that prints it has to be the same without it (#274).
import { act } from 'react';
import { hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { createRoutesStub, Outlet, ServerRouter, type EntryContext } from 'react-router';
import { afterEach, beforeEach, expect, it, vi, type MockInstance } from 'vitest';
import { NonceContext } from './nonce';
import { Layout, links } from './root';

// Vitest leaves a style sheet's address empty, and React complains about an empty href.
vi.mock('./app.css?url', () => ({ default: '/app.css' }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NONCE = 'nonce-of-this-response';
const loaderData = { root: { origin: 'https://sigma.test' } };

function Root() {
  return (
    <Layout>
      <Outlet />
    </Layout>
  );
}
const Page = () => <main>Договори</main>;

function serverHtml() {
  const route = { hasLoader: false, hasAction: false, hasErrorBoundary: false, module: '' };
  const context = {
    manifest: {
      entry: { imports: [], module: '' },
      routes: {
        root: { ...route, id: 'root', path: '' },
        page: { ...route, id: 'page', parentId: 'root', index: true },
      },
      url: '',
      version: '',
    },
    routeModules: { root: { default: Root, links }, page: { default: Page } },
    staticHandlerContext: {
      basename: '/',
      location: { pathname: '/', search: '', hash: '', state: null, key: 'default' },
      matches: [
        { params: {}, pathname: '/', pathnameBase: '/', route: { id: 'root', path: '' } },
        { params: {}, pathname: '/', pathnameBase: '/', route: { id: 'page', index: true } },
      ],
      loaderData,
      actionData: null,
      errors: null,
      statusCode: 200,
      loaderHeaders: {},
      actionHeaders: {},
    },
    serverHandoffString: '{}',
    future: {},
    ssr: true,
    isSpaMode: false,
    routeDiscovery: { mode: 'initial', manifestPath: '/__manifest' },
    serializeError: (error: Error) => error,
  } as unknown as EntryContext;
  return renderToString(
    <NonceContext.Provider value={NONCE}>
      <ServerRouter context={context} url="https://sigma.test/" nonce={NONCE} />
    </NonceContext.Provider>,
  );
}

/** Hydrates the document the way the browser does, without a nonce, and returns what React complained about. */
async function hydrate(document: Document) {
  const Stub = createRoutesStub([
    {
      id: 'root',
      path: '/',
      Component: Root,
      links,
      children: [{ id: 'page', index: true, Component: Page }],
    },
  ]);
  const complaints: string[] = [];
  consoleError.mockImplementation((...args) => complaints.push(args.map(String).join(' ')));
  let root!: ReturnType<typeof hydrateRoot>;
  await act(async () => {
    root = hydrateRoot(document, <Stub hydrationData={{ loaderData }} />, {
      onRecoverableError: (error) => complaints.push(String(error)),
    });
  });
  act(() => root.unmount());
  return complaints;
}

const parse = (html: string) => new DOMParser().parseFromString(html, 'text/html');

let consoleError: MockInstance<typeof console.error>;
beforeEach(() => {
  consoleError = vi.spyOn(console, 'error');
});
afterEach(() => consoleError.mockRestore());

it('hydrates the document without a mismatch', async () => {
  const document = parse(serverHtml());
  expect(document.querySelectorAll('link[rel="stylesheet"]')).toHaveLength(2);
  expect(await hydrate(document)).toEqual([]);
});

it('still reports a real difference on <body>', async () => {
  const document = parse(serverHtml().replace('<body>', '<body class="changed">'));
  expect((await hydrate(document)).join()).toContain('hydrated but some attributes');
});

it('gives every inline script the nonce of the response, and no stylesheet', () => {
  const document = parse(serverHtml());
  const inline = [...document.querySelectorAll('script:not([src], [type="application/ld+json"])')];
  expect(inline.length).toBeGreaterThan(0);
  for (const script of inline) expect(script.getAttribute('nonce')).toBe(NONCE);
  for (const link of document.querySelectorAll('link')) expect(link.getAttribute('nonce')).toBe('');
});
