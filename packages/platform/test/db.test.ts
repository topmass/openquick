import { describe, expect, it, vi } from 'vitest';

const g = globalThis as unknown as { WebSocketRequestResponsePair?: unknown };
if (typeof g.WebSocketRequestResponsePair === 'undefined') {
  g.WebSocketRequestResponsePair = class WebSocketRequestResponsePair {
    constructor(
      public request: string,
      public response: string,
    ) {}
  };
}

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject<E = unknown> {
    ctx: DurableObjectState;
    env: E;
    constructor(ctx: DurableObjectState, env: E) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

vi.mock('jose', () => ({
  createRemoteJWKSet: vi.fn(() => 'mock-jwks'),
  jwtVerify: vi.fn(async (token: string) => {
    if (token === 'valid-access-jwt') {
      return { payload: { email: 'alice@example.com' } };
    }
    if (token === 'valid-service-token-jwt') {
      return { payload: { common_name: 'agent-service-token' } };
    }
    throw new Error('invalid jwt');
  }),
}));

import worker, { SiteDO } from '../src/index';
import type { Env } from '../src/env';

interface DocRecord {
  collection: string;
  id: string;
  json: string;
  created_at: number;
  updated_at: number;
}

/** Minimal in-memory SqlStorage supporting SiteDO's document + rate-counter queries. */
function createFakeSql() {
  const docs = new Map<string, DocRecord>();
  const counters = new Map<string, { day: string; count: number }>();

  const cursor = (rows: Record<string, unknown>[], rowsWritten = 0) => ({
    toArray: () => rows,
    one: () => rows[0],
    rowsWritten,
    [Symbol.iterator]: () => rows[Symbol.iterator](),
  });

  return {
    exec(query: string, ...bindings: unknown[]) {
      const q = query.trim();

      if (q.startsWith('CREATE TABLE') || q.startsWith('ALTER TABLE')) {
        return cursor([]);
      }

      if (q.startsWith('SELECT day, count FROM counters WHERE key = ?')) {
        const row = counters.get(bindings[0] as string);
        return cursor(row ? [row] : []);
      }

      if (q.startsWith('INSERT OR REPLACE INTO counters VALUES')) {
        counters.set(bindings[0] as string, {
          day: bindings[1] as string,
          count: bindings[2] as number,
        });
        return cursor([], 1);
      }

      if (q.startsWith('SELECT collection, COUNT(*) AS count, MAX(updated_at) AS updated_at FROM documents')) {
        const grouped = new Map<string, { count: number; updated_at: number }>();
        for (const d of docs.values()) {
          const prev = grouped.get(d.collection);
          if (!prev) {
            grouped.set(d.collection, { count: 1, updated_at: d.updated_at });
          } else {
            prev.count += 1;
            if (d.updated_at > prev.updated_at) prev.updated_at = d.updated_at;
          }
        }
        const rows = [...grouped.entries()]
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([collection, stats]) => ({
            collection,
            count: stats.count,
            updated_at: stats.updated_at,
          }));
        return cursor(rows);
      }

      if (q.startsWith('SELECT id, json, created_at, updated_at FROM documents WHERE collection = ? AND id = ?')) {
        const key = `${bindings[0]}\0${bindings[1]}`;
        const d = docs.get(key);
        return cursor(
          d ? [{ id: d.id, json: d.json, created_at: d.created_at, updated_at: d.updated_at }] : [],
        );
      }

      if (q.startsWith('SELECT id, json, created_at, updated_at FROM documents WHERE collection = ?')) {
        const col = bindings[0] as string;
        const rows = [...docs.values()]
          .filter((d) => d.collection === col)
          .map((d) => ({ id: d.id, json: d.json, created_at: d.created_at, updated_at: d.updated_at }));
        return cursor(rows);
      }

      if (q.startsWith('INSERT INTO documents VALUES')) {
        const [collection, id, jsonText, created_at, updated_at] = bindings as [
          string,
          string,
          string,
          number,
          number,
        ];
        docs.set(`${collection}\0${id}`, { collection, id, json: jsonText, created_at, updated_at });
        return cursor([], 1);
      }

      if (q.startsWith('UPDATE documents SET json = ?, updated_at = ? WHERE collection = ? AND id = ?')) {
        const [jsonText, updated_at, collection, id] = bindings as [string, number, string, string];
        const key = `${collection}\0${id}`;
        const existing = docs.get(key);
        if (!existing) return cursor([], 0);
        docs.set(key, { ...existing, json: jsonText, updated_at });
        return cursor([], 1);
      }

      if (q.startsWith('DELETE FROM documents WHERE collection = ? AND id = ?')) {
        const key = `${bindings[0]}\0${bindings[1]}`;
        const deleted = docs.delete(key);
        return cursor([], deleted ? 1 : 0);
      }

      throw new Error(`unexpected SQL in test: ${q}`);
    },
  };
}

function createSiteDO(envOverrides: Partial<Env> = {}) {
  const sql = createFakeSql();
  const ctx = {
    storage: { sql },
    setWebSocketAutoResponse: () => {},
    getWebSockets: () => [],
  } as unknown as DurableObjectState;
  const env = { ...envOverrides } as Env;
  return new SiteDO(ctx, env);
}

function createWorkerEnv(envOverrides: Partial<Env> = {}) {
  const sites = new Map<string, SiteDO>();
  const env = {
    DEPLOY_TOKEN: 'test-deploy-token',
    WILDCARD_BASES: 'quick.example.com',
    ...envOverrides,
    SITE: {
      idFromName: (name: string) => name as unknown as DurableObjectId,
      get: (id: DurableObjectId) => {
        const name = id as unknown as string;
        let inst = sites.get(name);
        if (!inst) {
          inst = createSiteDO(envOverrides);
          sites.set(name, inst);
        }
        return {
          fetch: (input: RequestInfo | URL, init?: RequestInit) =>
            inst!.fetch(input instanceof Request ? input : new Request(input, init)),
        } as unknown as DurableObjectStub;
      },
    } as unknown as DurableObjectNamespace,
  } as Env;
  return { env, sites };
}

describe('SiteDO collection listing', () => {
  it('returns an empty list when no documents exist', async () => {
    const site = createSiteDO();
    const res = await site.fetch(new Request('https://do/db'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ collections: [] });
  });

  it('lists collections alphabetically with counts and latest updatedAt', async () => {
    const site = createSiteDO();
    const nowSpy = vi.spyOn(Date, 'now');

    nowSpy.mockReturnValue(1000);
    await site.fetch(
      new Request('https://do/db/posts', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'p1', title: 'First' }),
      }),
    );

    nowSpy.mockReturnValue(2000);
    await site.fetch(
      new Request('https://do/db/comments', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'c1', text: 'Nice' }),
      }),
    );

    nowSpy.mockReturnValue(3000);
    await site.fetch(
      new Request('https://do/db/posts', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'p2', title: 'Second' }),
      }),
    );

    nowSpy.mockReturnValue(4000);
    await site.fetch(
      new Request('https://do/db/team%20notes', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'n1', body: 'Hello' }),
      }),
    );

    const res = await site.fetch(new Request('https://do/db'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      collections: [
        { name: 'comments', count: 1, updatedAt: 2000 },
        { name: 'posts', count: 2, updatedAt: 3000 },
        { name: 'team notes', count: 1, updatedAt: 4000 },
      ],
    });

    // Updating a document bumps updatedAt without changing count.
    nowSpy.mockReturnValue(5000);
    await site.fetch(
      new Request('https://do/db/posts/p1', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Edited' }),
      }),
    );

    // Deleting the last document removes the collection from the list.
    await site.fetch(new Request('https://do/db/comments/c1', { method: 'DELETE' }));

    const after = await site.fetch(new Request('https://do/db/'));
    expect(after.status).toBe(200);
    expect(await after.json()).toEqual({
      collections: [
        { name: 'posts', count: 2, updatedAt: 5000 },
        { name: 'team notes', count: 1, updatedAt: 4000 },
      ],
    });

    nowSpy.mockRestore();
  });

  it('rejects non-GET methods on /db', async () => {
    const site = createSiteDO();
    const res = await site.fetch(new Request('https://do/db', { method: 'POST' }));
    expect(res.status).toBe(405);
  });
});

describe('Worker /__api/db auth and routing', () => {
  it('requires DEPLOY_TOKEN in public mode and lists collections when authorized', async () => {
    const { env } = createWorkerEnv();

    // Seed a document via the normal site DB route (still public in public mode).
    const createRes = await worker.fetch(
      new Request('https://mysite.quick.example.com/__api/db/posts', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'p1', title: 'Hello' }),
      }),
      env,
    );
    expect(createRes.status).toBe(201);

    // Regular collection reads still work without a token.
    const docsRes = await worker.fetch(
      new Request('https://mysite.quick.example.com/__api/db/posts'),
      env,
    );
    expect(docsRes.status).toBe(200);

    // Unauthenticated or wrong-token listing is rejected.
    const noAuth = await worker.fetch(
      new Request('https://mysite.quick.example.com/__api/db'),
      env,
    );
    expect(noAuth.status).toBe(401);

    const badAuth = await worker.fetch(
      new Request('https://mysite.quick.example.com/__api/db', {
        headers: { authorization: 'Bearer wrong-token' },
      }),
      env,
    );
    expect(badAuth.status).toBe(401);

    // Valid bearer token works in both subdomain and path modes, with or without trailing slash.
    const okSubdomain = await worker.fetch(
      new Request('https://mysite.quick.example.com/__api/db', {
        headers: { authorization: 'Bearer test-deploy-token' },
      }),
      env,
    );
    expect(okSubdomain.status).toBe(200);
    const body = (await okSubdomain.json()) as {
      collections: { name: string; count: number; updatedAt: number }[];
    };
    expect(body.collections).toHaveLength(1);
    expect(body.collections[0]).toMatchObject({ name: 'posts', count: 1 });
    expect(typeof body.collections[0].updatedAt).toBe('number');

    const okTrailingSlash = await worker.fetch(
      new Request('https://openquick.matt.workers.dev/mysite/__api/db/', {
        headers: { authorization: 'Bearer test-deploy-token' },
      }),
      env,
    );
    expect(okTrailingSlash.status).toBe(200);
    expect(await okTrailingSlash.json()).toEqual(body);

    // Non-GET requires auth first, then returns 405.
    const postNoAuth = await worker.fetch(
      new Request('https://mysite.quick.example.com/__api/db', { method: 'POST' }),
      env,
    );
    expect(postNoAuth.status).toBe(401);

    const postAuth = await worker.fetch(
      new Request('https://mysite.quick.example.com/__api/db', {
        method: 'POST',
        headers: { authorization: 'Bearer test-deploy-token' },
      }),
      env,
    );
    expect(postAuth.status).toBe(405);
  });

  it('returns 503 when DEPLOY_TOKEN is not configured', async () => {
    const { env } = createWorkerEnv({ DEPLOY_TOKEN: undefined });
    const res = await worker.fetch(
      new Request('https://mysite.quick.example.com/__api/db'),
      env,
    );
    expect(res.status).toBe(503);
  });

  it('allows Cloudflare Access JWTs (user and service tokens) in org mode', async () => {
    const { env } = createWorkerEnv({
      REQUIRE_ACCESS: '1',
      ACCESS_TEAM_DOMAIN: 'acme',
      ACCESS_AUD: 'aud-123',
    });

    // Without Access JWT or bearer token, accessGate blocks with 403.
    const blocked = await worker.fetch(
      new Request('https://mysite.quick.example.com/__api/db'),
      env,
    );
    expect(blocked.status).toBe(403);

    // User Access JWT succeeds without DEPLOY_TOKEN.
    const userRes = await worker.fetch(
      new Request('https://mysite.quick.example.com/__api/db', {
        headers: { 'cf-access-jwt-assertion': 'valid-access-jwt' },
      }),
      env,
    );
    expect(userRes.status).toBe(200);
    expect(await userRes.json()).toEqual({ collections: [] });

    // Service token JWT (no email claim) also succeeds without DEPLOY_TOKEN.
    const svcRes = await worker.fetch(
      new Request('https://mysite.quick.example.com/__api/db', {
        headers: { 'cf-access-jwt-assertion': 'valid-service-token-jwt' },
      }),
      env,
    );
    expect(svcRes.status).toBe(200);
    expect(await svcRes.json()).toEqual({ collections: [] });
  });

  it('permits authorization header in localhost CORS preflight', async () => {
    const { env } = createWorkerEnv();
    const res = await worker.fetch(
      new Request('https://mysite.quick.example.com/__api/db', {
        method: 'OPTIONS',
        headers: { origin: 'http://localhost:4400' },
      }),
      env,
    );
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe('http://localhost:4400');
    expect(res.headers.get('access-control-allow-headers')).toContain('authorization');
  });
});
