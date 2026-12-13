import { describe, expect, it } from 'vitest';
import {
  assetCandidates,
  injectBaseHref,
  isSpaNavigation,
  isValidSiteName,
  parseHostConfig,
  resolveTarget,
} from '../src/routing';
import {
  applyMountPrefix,
  matchRoutePattern,
  resolveMountPrefix,
  stripMountPrefix,
} from '../../sdk/src/route-core';

const cfg = parseHostConfig('quick.northwave.ai', 'quick.northwave.ai');
const bare = parseHostConfig(undefined, undefined);

describe('site names', () => {
  it('accepts normal names', () => {
    expect(isValidSiteName('mysite')).toBe(true);
    expect(isValidSiteName('lunch-poll-2')).toBe(true);
  });
  it('rejects reserved and malformed names', () => {
    for (const bad of ['__registry__', 'www', '-x', 'x-', 'UPPER', 'a'.repeat(64), 'a b', '']) {
      expect(isValidSiteName(bad)).toBe(false);
    }
  });
});

describe('workers.dev path mode', () => {
  it('routes root to platform', () => {
    expect(resolveTarget('openquick.matt.workers.dev', '/', bare)).toEqual({ kind: 'platform', path: '/' });
  });
  it('routes __platform paths to platform', () => {
    expect(resolveTarget('openquick.matt.workers.dev', '/__platform/health', bare)).toEqual({
      kind: 'platform',
      path: '/__platform/health',
    });
  });
  it('redirects bare site to trailing slash', () => {
    expect(resolveTarget('openquick.matt.workers.dev', '/mysite', bare)).toEqual({
      kind: 'redirect',
      location: '/mysite/',
    });
  });
  it('routes site paths', () => {
    expect(resolveTarget('openquick.matt.workers.dev', '/mysite/css/app.css', bare)).toEqual({
      kind: 'site',
      site: 'mysite',
      sitePath: '/css/app.css',
      mode: 'path',
      base: '/mysite',
    });
  });
  it('routes site api paths', () => {
    const t = resolveTarget('openquick.matt.workers.dev', '/mysite/__api/db/posts', bare);
    expect(t).toMatchObject({ kind: 'site', site: 'mysite', sitePath: '/__api/db/posts' });
  });
  it('rejects invalid site names', () => {
    expect(resolveTarget('openquick.matt.workers.dev', '/Bad_Name/x', bare)).toMatchObject({
      kind: 'invalid-site',
    });
  });
});

describe('custom domain modes', () => {
  it('path host serves path mode', () => {
    expect(resolveTarget('quick.northwave.ai', '/mysite/index.html', cfg)).toMatchObject({
      kind: 'site',
      site: 'mysite',
      mode: 'path',
    });
  });
  it('wildcard base serves subdomain mode', () => {
    expect(resolveTarget('mysite.quick.northwave.ai', '/about.html', cfg)).toEqual({
      kind: 'site',
      site: 'mysite',
      sitePath: '/about.html',
      mode: 'subdomain',
      base: '',
    });
  });
  it('subdomain root path', () => {
    expect(resolveTarget('mysite.quick.northwave.ai', '/', cfg)).toMatchObject({
      kind: 'site',
      sitePath: '/',
      mode: 'subdomain',
    });
  });
  it('ignores deeper labels', () => {
    expect(resolveTarget('a.b.quick.northwave.ai', '/', cfg)).toEqual({ kind: 'unknown-host' });
  });
  it('unknown hosts rejected', () => {
    expect(resolveTarget('evil.example.com', '/', cfg)).toEqual({ kind: 'unknown-host' });
  });
  it('handles host header with port', () => {
    expect(resolveTarget('quick.northwave.ai:443', '/mysite/', cfg)).toMatchObject({ site: 'mysite' });
  });
});

describe('asset candidates', () => {
  it('root serves index.html', () => {
    expect(assetCandidates('/')).toEqual(['index.html']);
  });
  it('directory paths serve index.html', () => {
    expect(assetCandidates('/docs/')).toEqual(['docs/index.html']);
  });
  it('extensionless paths try file then directory', () => {
    expect(assetCandidates('/about')).toEqual(['about', 'about/index.html']);
  });
  it('files resolve exactly', () => {
    expect(assetCandidates('/css/app.css')).toEqual(['css/app.css']);
  });
});

describe('SPA fallback & base href injection', () => {
  const htmlAccept = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';

  it('matches extensionless HTML navigations', () => {
    expect(isSpaNavigation('/posts/123', htmlAccept)).toBe(true);
    expect(isSpaNavigation('/posts/123/', htmlAccept)).toBe(true);
    expect(isSpaNavigation('/v1.0/overview', htmlAccept)).toBe(true);
  });

  it('rejects root, reserved /__, missing static files, and non-HTML fetches', () => {
    expect(isSpaNavigation('/', htmlAccept)).toBe(false);
    expect(isSpaNavigation('/__api/db/posts', htmlAccept)).toBe(false);
    expect(isSpaNavigation('/__files/123/doc.pdf', htmlAccept)).toBe(false);
    expect(isSpaNavigation('/css/app.css', htmlAccept)).toBe(false);
    expect(isSpaNavigation('/posts/123.json', htmlAccept)).toBe(false);
    expect(isSpaNavigation('/posts/123', '*/*')).toBe(false);
    expect(isSpaNavigation('/posts/123', null)).toBe(false);
  });

  it('injects <base> for subdomain and path-prefix modes', () => {
    const raw = '<!doctype html><html><head><title>App</title></head><body></body></html>';
    expect(injectBaseHref(raw, '')).toBe(
      '<!doctype html><html><head><base href="/"><title>App</title></head><body></body></html>',
    );
    expect(injectBaseHref(raw, '/mysite')).toBe(
      '<!doctype html><html><head><base href="/mysite/"><title>App</title></head><body></body></html>',
    );
  });

  it('handles head-less HTML and preserves existing <base>', () => {
    expect(injectBaseHref('<!doctype html><script src="__quick.js"></script>', '/mysite')).toBe(
      '<!doctype html><base href="/mysite/"><script src="__quick.js"></script>',
    );
    const custom = '<head><base href="/custom/"><link rel="stylesheet" href="a.css"></head>';
    expect(injectBaseHref(custom, '/mysite')).toBe(custom);
  });

  it('escapes HTML special characters in base href', () => {
    const raw = '<head></head>';
    expect(injectBaseHref(raw, `/a&b"'><script>alert(1)</script>`)).toBe(
      '<head><base href="/a&amp;b&quot;&#39;&gt;&lt;script&gt;alert(1)&lt;/script&gt;/"></head>',
    );
  });
});

describe('SDK quick.route helpers', () => {
  it('resolves mount prefixes across subdomain, path mode, and oquick dev', () => {
    expect(
      resolveMountPrefix(
        'https://mysite.caplans.party',
        'https://mysite.caplans.party',
        'https://mysite.caplans.party/posts/1',
      ),
    ).toBe('');
    expect(
      resolveMountPrefix(
        'https://openquick.matt.workers.dev/mysite',
        'https://openquick.matt.workers.dev',
        'https://openquick.matt.workers.dev/mysite/posts/1',
      ),
    ).toBe('/mysite');
    // oquick dev: remote base on workers.dev, page served at localhost root
    expect(
      resolveMountPrefix(
        'https://openquick.matt.workers.dev/mysite',
        'http://localhost:4400',
        'http://localhost:4400/posts/1',
      ),
    ).toBe('');
  });

  it('strips and applies mount prefixes symmetrically', () => {
    expect(stripMountPrefix('/mysite/', '/mysite')).toBe('/');
    expect(stripMountPrefix('/mysite/posts/42/', '/mysite')).toBe('/posts/42');
    expect(stripMountPrefix('/posts/42', '')).toBe('/posts/42');

    expect(applyMountPrefix('/', '/mysite')).toBe('/mysite/');
    expect(applyMountPrefix('/posts/42?tab=edit', '/mysite')).toBe('/mysite/posts/42?tab=edit');
    expect(applyMountPrefix('posts/42', '')).toBe('/posts/42');
    expect(applyMountPrefix('?tab=2', '/mysite')).toBe('/mysite/?tab=2');
    // Route sharing the same leading segment as the site mount prefix must stay symmetric
    expect(applyMountPrefix('/notes/spa-routing', '/notes')).toBe('/notes/notes/spa-routing');
    expect(stripMountPrefix('/notes/notes/spa-routing', '/notes')).toBe('/notes/spa-routing');
    expect(applyMountPrefix('/notes', '/notes')).toBe('/notes/notes');
    expect(stripMountPrefix('/notes/notes', '/notes')).toBe('/notes');
  });

  it('matches exact, parameterized, and wildcard route patterns', () => {
    expect(matchRoutePattern('/', '/')).toEqual({});
    expect(matchRoutePattern('/posts/:id', '/posts/hello%20world')).toEqual({ id: 'hello world' });
    expect(matchRoutePattern('/posts/:id/notes/:nid', '/posts/1/notes/9/')).toEqual({ id: '1', nid: '9' });
    expect(matchRoutePattern('/posts/:id', '/posts/1/extra')).toBeNull();
    expect(matchRoutePattern('/docs/*', '/docs/guides/routing')).toEqual({ '*': 'guides/routing' });
    expect(matchRoutePattern('*', '/anything/here')).toEqual({ '*': 'anything/here' });
  });
});

