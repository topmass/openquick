// Pure, environment-independent route matching & mount-prefix math for OpenQuick.
// Shared between the browser SDK (`quick.route`) and Vitest unit tests.

/** Determine the pathname prefix where this site is mounted on the current origin. */
export function resolveMountPrefix(sdkBase: string, currentOrigin: string, currentHref: string): string {
  try {
    const baseUrl = new URL(sdkBase || '/', currentHref);
    // In `oquick dev`, sdkBase points at the remote worker while the page runs on localhost.
    if (baseUrl.origin !== currentOrigin) return '';
    const clean = baseUrl.pathname.replace(/\/+$/, '');
    return clean === '/' ? '' : clean;
  } catch {
    return '';
  }
}

/** Convert a browser pathname into a normalized site-relative route path (`/` or `/foo/bar`). */
export function stripMountPrefix(pathname: string, mountPrefix: string): string {
  let rest = pathname || '/';
  if (mountPrefix && (rest === mountPrefix || rest.startsWith(`${mountPrefix}/`))) {
    rest = rest.slice(mountPrefix.length) || '/';
  }
  if (!rest.startsWith('/')) rest = `/${rest}`;
  if (rest.length > 1) rest = rest.replace(/\/+$/, '');
  return rest || '/';
}

/** Prepend the site's mount prefix onto a site-relative target (`/posts/1?x=1#top`). */
export function applyMountPrefix(to: string, mountPrefix: string): string {
  const raw = to.trim();
  if (!raw || raw === '/') return `${mountPrefix}/`;
  if (raw.startsWith('?') || raw.startsWith('#')) return `${mountPrefix}/${raw}`;
  const normalized = raw.startsWith('/') ? raw : `/${raw}`;
  return `${mountPrefix}${normalized}`;
}

export function safeDecode(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

/**
 * Match a route pattern (`/`, `/posts/:id`, `/files/*`, `*`) against a site-relative path.
 * Returns extracted `params` on match, or `null` otherwise.
 */
export function matchRoutePattern(pattern: string, path: string): Record<string, string> | null {
  const normPath = path.length > 1 ? path.replace(/\/+$/, '') : path || '/';
  if (pattern === '*') return { '*': normPath.slice(1) };

  const normPat = pattern.length > 1 ? pattern.replace(/\/+$/, '') : pattern || '/';
  if (normPat === '/' && normPath === '/') return {};

  const patParts = normPat.split('/').filter(Boolean);
  const pathParts = normPath.split('/').filter(Boolean);
  const params: Record<string, string> = {};

  for (let i = 0; i < patParts.length; i++) {
    const seg = patParts[i];
    if (seg === '*') {
      params['*'] = pathParts.slice(i).map(safeDecode).join('/');
      return params;
    }
    if (i >= pathParts.length) return null;
    if (seg.startsWith(':') && seg.length > 1) {
      params[seg.slice(1)] = safeDecode(pathParts[i]);
      continue;
    }
    if (safeDecode(seg) !== safeDecode(pathParts[i])) return null;
  }

  return patParts.length === pathParts.length ? params : null;
}
