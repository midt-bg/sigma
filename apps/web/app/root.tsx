import { lazy } from 'react';
import { getDb } from '@sigma/db';
import {
  Links,
  Meta,
  Outlet,
  redirect,
  Scripts,
  ScrollRestoration,
  useNavigation,
  useRouteLoaderData,
} from 'react-router';

import type { Route } from './+types/root';
import { useNonce } from './nonce';
import { SiteHeader } from './components/SiteHeader';
import { SiteFooter } from './components/SiteFooter';
import { AccessibilityWidget } from './components/AccessibilityWidget';
import { ScrollToTop } from './components/ScrollToTop';
import { ErrorPage } from './components/ErrorPage';
import { assistantDemoEnabled } from './lib/assistant-demo/flag';
import { getFooterCoverage, type FooterCoverage } from './lib/coverage';
import { serializeJsonForScript } from './lib/json-ld';
import { canonicalPathname } from './lib/canonical-path';
import { budgetUrl } from './lib/sister-sites';
import { sigmaVersion } from './lib/meta';
import { isD1Refusal, withDbRetry } from './lib/retry';
import { useRouteFocus } from './lib/route-focus';
import stylesheet from './app.css?url';

// Downloaded only where the demo is on (lib/assistant-demo/flag.ts). There is no <Suspense>: the button is a part
// of the page the server sends.
const AssistantDemoDock = lazy(() => import('./components/assistant-demo/AssistantDemoDock'));

// The editorial design uses a system serif/mono/sans stack (see app.css @theme) — no webfont request.
// Brand favicons (white „С“ on the deep-red tile) live in /public; declare them so the head is explicit.
export const links: Route.LinksFunction = () => [
  // Link the global stylesheet explicitly (instead of a side-effect import) so it is a real
  // <link> in the document head in dev too, not injected by JS after first paint - which avoids
  // a flash of unstyled content on a full reload. In production both paths emit the same <link>.
  { rel: 'stylesheet', href: stylesheet },
  { rel: 'icon', href: '/favicon.ico', sizes: '48x48' },
  { rel: 'icon', type: 'image/png', sizes: '32x32', href: '/favicon-32.png' },
  { rel: 'icon', type: 'image/png', sizes: '16x16', href: '/favicon-16.png' },
  { rel: 'apple-touch-icon', sizes: '180x180', href: '/apple-touch-icon.png' },
  { rel: 'stylesheet', href: '/assets/accessibility/accessibility.css' },
];

// One cheap read for the chrome: the coverage and refresh dates shown in the footer on every page.
export async function loader({ context, request }: Route.LoaderArgs) {
  // Canonicalise the path: `/companies/` (which otherwise silently renders the list and triggers a
  // hydration mismatch), `/Companies` and an upper-case person id redirect to the one canonical URL.
  // Root loader runs for every route.
  const url = new URL(request.url);
  const pathname = canonicalPathname(url.pathname);
  if (pathname !== url.pathname) throw redirect(pathname + url.search, 301);
  // Wrapped like the leaf loaders: this chrome read runs on every route, so a transient D1 fault
  // here would 500 the whole page (incl. the entity pages this PR targets) without the retry.
  // An overloaded D1 is not retried (lib/retry.ts) — and the footer is not worth a page: the page
  // renders without the figures and the worker keeps that copy at the edge only briefly
  // (workers/app.ts). Its own loader, if it has one, still decides whether the page itself fails.
  let coverage: FooterCoverage | null = null;
  try {
    coverage = await withDbRetry(() => getFooterCoverage(getDb(context.cloudflare.env)));
    // The same row is the data generation; the worker stamps it on the response (workers/health.ts).
    if (coverage.refreshedAt) context.markGeneration?.(coverage.refreshedAt);
  } catch (error) {
    if (!isD1Refusal(error)) throw error;
    context.markDegraded?.('footer');
  }
  return {
    ...(coverage ?? { asOf: null, refreshedAt: null, coverageEndYear: null }),
    coverageUnavailable: coverage === null,
    origin: url.origin,
    budgetUrl: budgetUrl(context.cloudflare.env.BUDGET_URL),
    // The key is absent without the demo, so the page stays exactly what it was.
    ...(assistantDemoEnabled(context.cloudflare.env, request) && { assistantDemo: true as const }),
  };
}

// Scroll-restoration key for list pages. Filters and sort live in the query string under a stable
// pathname, so keying on pathname alone preserves the visitor's scroll position when they change a
// filter or sort instead of jumping to the top (issue #13). Pagination is the deliberate exception:
// Prev/Next carry a keyset `cursor` (which a filter or sort change resets), so a URL with a cursor
// gets its own key and lands at the top — the conventional paging behaviour.
function scrollKey(location: { pathname: string; search: string }): string {
  const cursor = new URLSearchParams(location.search).get('cursor');
  return cursor ? `${location.pathname}?cursor=${cursor}` : location.pathname;
}

export function Layout({ children }: { children: React.ReactNode }) {
  const nonce = useNonce();
  const rootData = useRouteLoaderData('root') as { origin?: string } | undefined;
  const origin = rootData?.origin;
  const imageUrl = origin ? `${origin}/og.png` : undefined;
  const schemaOrg = origin
    ? serializeJsonForScript({
        '@context': 'https://schema.org',
        '@graph': [
          {
            '@type': 'Organization',
            '@id': `${origin}/#organization`,
            name: 'СИГМА',
            alternateName: 'Система за Интегриран Граждански Мониторинг и Анализ',
            url: origin,
            logo: { '@type': 'ImageObject', url: `${origin}/logo.svg` },
          },
          {
            '@type': 'WebSite',
            '@id': `${origin}/#website`,
            url: origin,
            name: 'СИГМА',
            description: 'Платформа за прозрачност на обществените поръчки в България',
            inLanguage: 'bg',
            publisher: { '@id': `${origin}/#organization` },
            potentialAction: {
              '@type': 'SearchAction',
              target: {
                '@type': 'EntryPoint',
                urlTemplate: `${origin}/search?q={search_term_string}`,
              },
              'query-input': 'required name=search_term_string',
            },
          },
        ],
      })
    : null;
  return (
    <html lang="bg">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta property="og:type" content="website" />
        <meta property="og:site_name" content="СИГМА" />
        <meta property="og:locale" content="bg_BG" />
        {sigmaVersion() && <meta name="sigma-version" content={sigmaVersion()} />}
        {imageUrl && (
          <>
            <meta property="og:image" content={imageUrl} />
            <meta property="og:image:width" content="1200" />
            <meta property="og:image:height" content="630" />
            <meta
              property="og:image:alt"
              content="СИГМА — платформа за прозрачност на обществените поръчки"
            />
            <meta property="og:image:type" content="image/png" />
          </>
        )}
        <meta name="twitter:card" content="summary_large_image" />
        {imageUrl && <meta name="twitter:image" content={imageUrl} />}
        <Meta />
        {/* The empty nonce makes the server and the browser render the same <link>. Without it React Router
            falls back to the nonce of <ServerRouter>, which the browser never receives, and React reports a
            hydration mismatch on every page in development (#274). Styles are allowed by `style-src 'self'`,
            not by a nonce (lib/security.ts); the scripts below keep the real one. */}
        <Links nonce="" />
        {schemaOrg && (
          <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: schemaOrg }} />
        )}
        <script src="/assets/accessibility/accessibility.js" defer />
      </head>
      <body>
        {children}
        <ScrollRestoration nonce={nonce} getKey={scrollKey} />
        <Scripts nonce={nonce} />
      </body>
    </html>
  );
}

// Thin top progress bar so cross-route navigation doesn't feel dead on slow networks.
// `useNavigation().state` is 'idle' on the server and the first client render, so the
// initial markup matches SSR — the bar only appears once a client-side transition starts.
function RouteProgress() {
  const busy = useNavigation().state !== 'idle';
  // States live in CSS (.route-progress[data-busy]), so no inline style is needed — that is the
  // point of the style-src CSP tightening. Reduced motion is honoured by the global
  // `@media (prefers-reduced-motion: reduce)` rule in app.css, which now reaches this element.
  return <div className="route-progress" aria-hidden="true" data-busy={busy} />;
}

export default function App({ loaderData }: Route.ComponentProps) {
  const routeAnnouncement = useRouteFocus();

  return (
    <>
      <RouteProgress />
      <a className="skip" href="#main">
        Към съдържанието
      </a>
      <SiteHeader />
      <Outlet />
      <SiteFooter
        asOf={loaderData.asOf}
        refreshedAt={loaderData.refreshedAt}
        endYear={loaderData.coverageEndYear}
        unavailable={loaderData.coverageUnavailable}
        budgetUrl={loaderData.budgetUrl}
      />
      <ScrollToTop />
      {loaderData.assistantDemo && <AssistantDemoDock />}
      <AccessibilityWidget />
      <p className="sr-only" aria-live="polite">
        {routeAnnouncement}
      </p>
    </>
  );
}

// Errors render inside the chrome so a 404/500 still looks like СИГМА and keeps the nav.
export function ErrorBoundary({ error }: Route.ErrorBoundaryProps) {
  return <ErrorPage error={error} />;
}
