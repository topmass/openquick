// Zero-config client-side router for OpenQuick sites.
// Handles all three URL modes (subdomain, custom-domain path, workers.dev/<site>/)
// plus `oquick dev` automatically by resolving paths relative to the site's mount prefix.

import {
  applyMountPrefix,
  matchRoutePattern,
  resolveMountPrefix,
  safeDecode,
  stripMountPrefix,
} from './route-core';

export interface RouteLocation {
  /** Site-relative pathname starting with `/` (e.g. `/posts/123` even under `/mysite/posts/123`). */
  path: string;
  /** Parsed URLSearchParams for the current query string. */
  query: URLSearchParams;
  /** Hash fragment without `#` (decoded when valid UTF-8), or `""`. */
  hash: string;
}

export interface RouteMatch extends RouteLocation {
  params: Record<string, string>;
}

export type RouteHandler = (match: RouteMatch) => void;
export type RouteTable = Record<string, RouteHandler>;

export interface GoOptions {
  replace?: boolean;
  state?: Record<string, unknown>;
}

export interface RouteOptions {
  /** Intercept plain left-clicks on same-site `<a>` elements (default `true`). */
  links?: boolean;
}

export interface QuickRouter {
  (routes: RouteTable, opts?: RouteOptions): () => void;
  current(): RouteLocation;
  href(to: string): string;
  go(to: string, opts?: GoOptions): void;
  back(fallback?: string): void;
  subscribe(listener: (loc: RouteLocation) => void, opts?: RouteOptions): () => void;
  match(pattern: string, path?: string): Record<string, string> | null;
}

const STATE_KEY = '__oqIdx';

export function createRouter(sdkBase: string): QuickRouter {
  const mountPrefix = resolveMountPrefix(sdkBase, location.origin, location.href);
  const listeners = new Set<(loc: RouteLocation) => void>();
  let linkOwners = 0;
  let globalAttached = false;

  function ensureInitialState() {
    const st = history.state;
    if (!st || typeof st !== 'object' || typeof (st as Record<string, unknown>)[STATE_KEY] !== 'number') {
      try {
        history.replaceState({ ...(st && typeof st === 'object' ? st : {}), [STATE_KEY]: 0 }, '');
      } catch {
        /* ignore sandboxed iframe restrictions */
      }
    }
  }

  function current(): RouteLocation {
    return {
      path: stripMountPrefix(location.pathname, mountPrefix),
      query: new URLSearchParams(location.search),
      hash: location.hash ? safeDecode(location.hash.slice(1)) : '',
    };
  }

  function notify() {
    const loc = current();
    for (const fn of [...listeners]) fn(loc);
  }

  function onPopState() {
    ensureInitialState();
    notify();
  }

  function onDocumentClick(event: MouseEvent) {
    if (linkOwners <= 0 || event.defaultPrevented || event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;

    const target = event.target as Element | null;
    const anchor = target?.closest?.('a[href]') as HTMLAnchorElement | null;
    if (!anchor) return;
    if (anchor.target && anchor.target !== '_self') return;
    if (anchor.hasAttribute('download') || anchor.hasAttribute('data-no-route')) return;
    if ((anchor.getAttribute('rel') ?? '').split(/\s+/).includes('external')) return;

    const rawHref = anchor.getAttribute('href') ?? '';
    if (!rawHref) return;

    // Because `<base>` points at the site root, keep bare `#fragment` anchors on the current path.
    if (rawHref.startsWith('#')) {
      event.preventDefault();
      ensureInitialState();
      const idx = ((history.state as Record<string, number> | null)?.[STATE_KEY] ?? 0) + 1;
      history.pushState({ [STATE_KEY]: idx }, '', `${location.pathname}${location.search}${rawHref}`);
      const id = safeDecode(rawHref.slice(1));
      if (id) document.getElementById(id)?.scrollIntoView();
      notify();
      return;
    }

    const explicitRoute = anchor.getAttribute('data-route');
    if (explicitRoute) {
      event.preventDefault();
      go(explicitRoute);
      return;
    }

    let resolved: URL;
    try {
      resolved = new URL(anchor.href, location.href);
    } catch {
      return;
    }
    if (resolved.origin !== location.origin) return;

    if (mountPrefix && resolved.pathname !== mountPrefix && !resolved.pathname.startsWith(`${mountPrefix}/`)) {
      return;
    }

    const siteRelPath = stripMountPrefix(resolved.pathname, mountPrefix);
    if (siteRelPath.startsWith('/__')) return;
    const last = siteRelPath.split('/').pop() ?? '';
    if (last.includes('.')) return;

    event.preventDefault();
    go(`${siteRelPath}${resolved.search}${resolved.hash}`);
  }

  function attachGlobalsIfNeeded() {
    if (globalAttached) return;
    globalAttached = true;
    ensureInitialState();
    window.addEventListener('popstate', onPopState);
    document.addEventListener('click', onDocumentClick);
  }

  function detachGlobalsIfIdle() {
    if (!globalAttached || listeners.size > 0) return;
    globalAttached = false;
    window.removeEventListener('popstate', onPopState);
    document.removeEventListener('click', onDocumentClick);
  }

  function href(to: string): string {
    return applyMountPrefix(to, mountPrefix);
  }

  function go(to: string, opts: GoOptions = {}) {
    ensureInitialState();
    const targetUrl = applyMountPrefix(to, mountPrefix);
    const curFull = `${location.pathname}${location.search}${location.hash}`;
    const prevIdx = (history.state as Record<string, number> | null)?.[STATE_KEY] ?? 0;
    const replace = opts.replace ?? targetUrl === curFull;
    const nextState = { ...(opts.state ?? {}), [STATE_KEY]: replace ? prevIdx : prevIdx + 1 };
    if (replace) history.replaceState(nextState, '', targetUrl);
    else history.pushState(nextState, '', targetUrl);
    notify();
  }

  function back(fallback = '/') {
    ensureInitialState();
    const idx = (history.state as Record<string, number> | null)?.[STATE_KEY] ?? 0;
    if (idx > 0) history.back();
    else go(fallback, { replace: true });
  }

  function subscribe(listener: (loc: RouteLocation) => void, opts: RouteOptions = {}): () => void {
    const interceptLinks = opts.links !== false;
    attachGlobalsIfNeeded();
    listeners.add(listener);
    if (interceptLinks) linkOwners++;
    listener(current());
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      listeners.delete(listener);
      if (interceptLinks) linkOwners = Math.max(0, linkOwners - 1);
      detachGlobalsIfIdle();
    };
  }

  function route(routes: RouteTable, opts: RouteOptions = {}): () => void {
    const entries = Object.entries(routes);
    return subscribe((loc) => {
      for (const [pattern, handler] of entries) {
        if (pattern === '*') continue;
        const params = matchRoutePattern(pattern, loc.path);
        if (params) {
          handler({ ...loc, params });
          return;
        }
      }
      if (routes['*']) {
        routes['*']({ ...loc, params: { '*': loc.path.slice(1) } });
      }
    }, opts);
  }

  route.current = current;
  route.href = href;
  route.go = go;
  route.back = back;
  route.subscribe = subscribe;
  route.match = (pattern: string, path = current().path) => matchRoutePattern(pattern, path);

  return route;
}
