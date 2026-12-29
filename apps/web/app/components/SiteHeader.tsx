import { useEffect, useId, useRef, useState } from 'react';
import { Link, NavLink, useLocation, useSearchParams } from 'react-router';
import { SmartSearch } from './SmartSearch';
import { ANALYTICS_NAV_PATHS } from '../lib/analytics-lenses';
import { routeQueryParams } from '../lib/query-params';

type NavItem = {
  to: string;
  label: string;
  end?: boolean;
  activePaths?: string[];
};

const NAV: NavItem[] = [
  { to: '/', label: 'Начало', end: true },
  { to: '/authorities', label: 'Институции' },
  { to: '/companies', label: 'Компании' },
  { to: '/contracts', label: 'Договори' },
  { to: '/plans', label: 'Планове' },
  { to: '/weeks', label: 'Седмици' },
  { to: '/conflicts', label: 'Длъжностни лица' },
  { to: '/analytics', label: 'Анализи', activePaths: [...ANALYTICS_NAV_PATHS] },
  { to: '/methodology', label: 'Методология' },
];

const SEARCH_ICON = (
  <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <circle cx="10.5" cy="10.5" r="6.5" fill="none" stroke="currentColor" strokeWidth="1.75" />
    <line
      x1="15.4"
      y1="15.4"
      x2="20"
      y2="20"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
    />
  </svg>
);

function pathMatches(pathname: string, base: string): boolean {
  return pathname === base || pathname.startsWith(`${base}/`);
}

// Masthead: serif brand + mono nav. The search icon opens a drawer below the mast; on mobile the
// nav collapses into a slide-in drawer with a dimmed backdrop. All interaction is React state — no
// external script — so the strict CSP needs no script allowance beyond the framework nonce. SSR
// renders everything closed; the handlers wire up on hydration. Without JavaScript the two buttons
// would do nothing: the menu is then shown as a plain row of links and search is a link to /search.
export function SiteHeader() {
  const location = useLocation();
  const [searchParams] = useSearchParams();
  // Prefill from the active query so reopening search on a results page shows it. Only where the route
  // reads `q`: elsewhere the edge cache and the server render ignore it, so `/?q=…` stays the home page.
  const activeQuery = routeQueryParams(location.pathname).includes('q')
    ? (searchParams.get('q') ?? '')
    : '';
  const [searchOpen, setSearchOpen] = useState(false);
  const [navOpen, setNavOpen] = useState(false);
  const drawerId = useId();
  const navId = useId();
  const drawerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const searchToggleRef = useRef<HTMLButtonElement>(null);
  const navToggleRef = useRef<HTMLButtonElement>(null);
  const navCloseRef = useRef<HTMLButtonElement>(null);
  const navRef = useRef<HTMLElement>(null);
  // Set when the drawer is closed by its own controls (×, Esc, backdrop), not by following a link.
  const returnNavFocus = useRef(false);

  // Focus the field when the search drawer opens.
  useEffect(() => {
    if (searchOpen) inputRef.current?.focus({ preventScroll: true });
  }, [searchOpen]);

  // Move focus into the nav drawer when it opens (keyboard users land on the close control), and back
  // to „Меню" when it closes. Both run after the commit: the toggle sits in `.site-actions`, which is
  // inert while the drawer is open, so focusing it any earlier is a silent no-op.
  useEffect(() => {
    if (navOpen) {
      navCloseRef.current?.focus({ preventScroll: true });
    } else if (returnNavFocus.current) {
      returnNavFocus.current = false;
      navToggleRef.current?.focus();
    }
  }, [navOpen]);

  const closeNav = () => {
    returnNavFocus.current = true;
    setNavOpen(false);
  };

  // Lock body scroll behind the open nav drawer so the dimmed page doesn't scroll under it.
  useEffect(() => {
    if (!navOpen) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
    };
  }, [navOpen]);

  // Esc closes whichever surface is open (and returns focus to the control that opened it). While the
  // nav drawer is open, Tab and Shift+Tab cycle inside it instead of walking the page behind it.
  useEffect(() => {
    if (!searchOpen && !navOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Tab' && navOpen && navRef.current) {
        const items = [...navRef.current.querySelectorAll<HTMLElement>('button, a[href]')];
        const first = items[0];
        const last = items[items.length - 1];
        const active = document.activeElement;
        const edge = e.shiftKey ? first : last;
        if (active === edge || !navRef.current.contains(active)) {
          e.preventDefault();
          (e.shiftKey ? last : first)?.focus();
        }
        return;
      }
      // An Escape the search field already used to close its suggestions is not also for the drawer.
      // React listens on the document too, so its stopPropagation() does not keep it from here.
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (searchOpen) {
        setSearchOpen(false);
        searchToggleRef.current?.focus();
      }
      if (navOpen) closeNav();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [searchOpen, navOpen]);

  // Click outside the search drawer closes it.
  useEffect(() => {
    if (!searchOpen) return;
    const onClick = (e: MouseEvent) => {
      const t = e.target as Node;
      if (drawerRef.current?.contains(t) || searchToggleRef.current?.contains(t)) return;
      setSearchOpen(false);
    };
    document.addEventListener('click', onClick);
    return () => document.removeEventListener('click', onClick);
  }, [searchOpen]);

  // Returning to the desktop layout clears an open mobile nav.
  useEffect(() => {
    const mq = window.matchMedia('(min-width: 1061px)');
    const onChange = (e: MediaQueryListEvent) => e.matches && setNavOpen(false);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  return (
    <>
      <header className="site-header" role="banner">
        <div className="site-header-inner">
          <Link
            className="brand"
            to="/"
            aria-label="СИГМА — начална страница"
            title="Система за интегриран граждански мониторинг и анализ на обществените поръчки"
            inert={navOpen}
          >
            <img className="brand-logo" src="/logo.svg" width={523} height={115} alt="СИГМА" />
            <span className="brand-sub">Платформа за прозрачност на обществените поръчки</span>
          </Link>
          <nav
            ref={navRef}
            className={`site-nav${navOpen ? ' is-open' : ''}`}
            id={navId}
            aria-label="Главна навигация"
          >
            <div className="site-nav-head">
              <span className="site-nav-head-label">Навигация</span>
              <button
                ref={navCloseRef}
                type="button"
                className="site-nav-close"
                aria-label="Затвори менюто"
                onClick={closeNav}
              >
                ×
              </button>
            </div>
            {NAV.map((item) => {
              // „Анализи" must highlight for the whole analytics family (its lens routes), not just
              // /analytics. NavLink derives aria-current from its own `to` match and overrides a
              // passed prop, so for the grouped entry we use a plain Link and drive aria-current
              // (which the existing `a[aria-current='page']` styles) from a prefix match ourselves.
              if (item.activePaths) {
                const active = item.activePaths.some((path) =>
                  pathMatches(location.pathname, path),
                );
                return (
                  <Link
                    key={item.to}
                    to={item.to}
                    aria-current={active ? 'page' : undefined}
                    className={active ? 'active' : undefined}
                    onClick={() => setNavOpen(false)}
                  >
                    {item.label}
                  </Link>
                );
              }
              return (
                <NavLink
                  key={item.to}
                  to={item.to}
                  end={item.end}
                  onClick={() => setNavOpen(false)}
                >
                  {item.label}
                </NavLink>
              );
            })}
          </nav>
          <div className="site-actions" inert={navOpen}>
            <button
              ref={searchToggleRef}
              className="nav-search"
              type="button"
              aria-label="Търсене"
              aria-expanded={searchOpen}
              aria-controls={drawerId}
              onClick={() => setSearchOpen((v) => !v)}
            >
              {SEARCH_ICON}
              <span className="nav-search-text">Търсене</span>
            </button>
            {/* Without JavaScript the button opens nothing (it is hidden then, chrome.css); the
                search page is a plain form. */}
            <noscript>
              <a className="nav-search" href="/search" aria-label="Търсене">
                {SEARCH_ICON}
              </a>
            </noscript>
            <button
              ref={navToggleRef}
              className="nav-toggle"
              type="button"
              aria-label="Меню"
              aria-expanded={navOpen}
              aria-controls={navId}
              onClick={() => setNavOpen((v) => !v)}
            >
              <span className="nav-toggle-box" aria-hidden="true">
                <span />
                <span />
              </span>
              <span className="nav-toggle-text">Меню</span>
            </button>
          </div>
        </div>
      </header>

      {/* Dimmed backdrop behind the mobile nav drawer — pointer convenience; Esc and the × also close. */}
      <div
        className={`nav-backdrop${navOpen ? ' is-open' : ''}`}
        aria-hidden="true"
        onClick={closeNav}
      />

      <div
        ref={drawerRef}
        className={`search-drawer${searchOpen ? ' is-open' : ''}`}
        id={drawerId}
        inert={!searchOpen || navOpen}
      >
        <div className="search-drawer-inner">
          <SmartSearch
            variant="drawer"
            defaultValue={activeQuery}
            inputRef={inputRef}
            onNavigate={() => setSearchOpen(false)}
          />
          <button
            type="button"
            className="search-drawer-close"
            aria-label="Затвори търсенето"
            onClick={() => {
              setSearchOpen(false);
              searchToggleRef.current?.focus();
            }}
          >
            ×
          </button>
        </div>
      </div>
    </>
  );
}
