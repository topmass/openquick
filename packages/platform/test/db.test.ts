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

function parseJsonPathKey(rawPath: unknown): string {
  if (typeof rawPath !== 'string' || !rawPath.startsWith('$.')) {
    throw new Error(`unexpected JSON path in test: ${String(rawPath)}`);
  }
  const parsed = JSON.parse(rawPath.slice(2));
  if (typeof parsed !== 'string') {
    throw new Error(`unexpected JSON path key in test: ${rawPath}`);
  }
  return parsed;
}

function sqlJsonType(obj: Record<string, unknown>, key: string): string | null {
  if (!Object.prototype.hasOwnProperty.call(obj, key)) return null;
  const val = obj[key];
  if (val === null) return 'null';
  if (val === true) return 'true';
  if (val === false) return 'false';
  if (typeof val === 'string') return 'text';
  if (typeof val === 'number') return Number.isInteger(val) ? 'integer' : 'real';
  if (Array.isArray(val)) return 'array';
  if (typeof val === 'object') return 'object';
  return null;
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

      const listMatch = q.match(
        /^SELECT id, json, created_at, updated_at FROM documents WHERE (.+) ORDER BY created_at (ASC|DESC), id (ASC|DESC) LIMIT \? OFFSET \?$/,
      );
      if (listMatch) {
        const whereClause = listMatch[1];
        const createdDir = listMatch[2];
        const idDir = listMatch[3];
        if (!whereClause.startsWith('collection = ?')) {
          throw new Error(`unexpected WHERE clause in test: ${whereClause}`);
        }
        const col = bindings[0] as string;
        let bIdx = 1;
        let pos = 'collection = ?'.length;
        const predicates: Array<(d: DocRecord, obj: Record<string, unknown>) => boolean> = [];

        while (pos < whereClause.length) {
          const rest = whereClause.slice(pos);
          if (rest.startsWith(' AND 0')) {
            predicates.push(() => false);
            pos += ' AND 0'.length;
          } else if (rest.startsWith(' AND id = ?')) {
            const targetId = bindings[bIdx++];
            predicates.push((d) => d.id === targetId);
            pos += ' AND id = ?'.length;
          } else if (rest.startsWith(" AND json_type(json, ?) IN ('integer', 'real') AND json_extract(json, ?) = ?")) {
            const typeKey = parseJsonPathKey(bindings[bIdx++]);
            const extractKey = parseJsonPathKey(bindings[bIdx++]);
            const expectedVal = bindings[bIdx++];
            if (typeKey !== extractKey) {
              throw new Error(`mismatched JSON path keys in number filter: ${typeKey} vs ${extractKey}`);
            }
            predicates.push((_, obj) => {
              const t = sqlJsonType(obj, typeKey);
              return (t === 'integer' || t === 'real') && obj[typeKey] === expectedVal;
            });
            pos += " AND json_type(json, ?) IN ('integer', 'real') AND json_extract(json, ?) = ?".length;
          } else if (rest.startsWith(' AND json_type(json, ?) = ? AND json_extract(json, ?) = ?')) {
            const typeKey = parseJsonPathKey(bindings[bIdx++]);
            const expectedType = bindings[bIdx++];
            const extractKey = parseJsonPathKey(bindings[bIdx++]);
            const expectedVal = bindings[bIdx++];
            if (typeKey !== extractKey) {
              throw new Error(`mismatched JSON path keys in typed filter: ${typeKey} vs ${extractKey}`);
            }
            predicates.push((_, obj) => sqlJsonType(obj, typeKey) === expectedType && obj[typeKey] === expectedVal);
            pos += ' AND json_type(json, ?) = ? AND json_extract(json, ?) = ?'.length;
          } else if (rest.startsWith(' AND json_type(json, ?) = ?')) {
            const typeKey = parseJsonPathKey(bindings[bIdx++]);
            const expectedType = bindings[bIdx++];
            predicates.push((_, obj) => sqlJsonType(obj, typeKey) === expectedType);
            pos += ' AND json_type(json, ?) = ?'.length;
          } else {
            throw new Error(`unexpected WHERE clause in test: ${whereClause}`);
          }
        }

        if (bIdx !== bindings.length - 2) {
          throw new Error(`binding count mismatch in test: ${bIdx} vs ${bindings.length}`);
        }
        const limit = bindings[bIdx++] as number;
        const offset = bindings[bIdx++] as number;
        if (!Number.isSafeInteger(limit) || !Number.isSafeInteger(offset)) {
          throw new Error('datatype mismatch');
        }

        const matched = [...docs.values()].filter((d) => {
          if (d.collection !== col) return false;
          if (predicates.length === 0) return true;
          const obj = JSON.parse(d.json) as Record<string, unknown>;
          return predicates.every((pred) => pred(d, obj));
        });

        matched.sort((a, b) => {
          if (a.created_at !== b.created_at) {
            return createdDir === 'DESC' ? b.created_at - a.created_at : a.created_at - b.created_at;
          }
          if (a.id === b.id) return 0;
          const cmp = a.id < b.id ? -1 : 1;
          return idDir === 'DESC' ? -cmp : cmp;
        });

        const start = offset > 0 ? offset : 0;
        const sliced = limit < 0 ? matched.slice(start) : matched.slice(start, start + limit);
        return cursor(
          sliced.map((d) => ({ id: d.id, json: d.json, created_at: d.created_at, updated_at: d.updated_at })),
        );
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

describe('Worker /__api/db/:collection query forwarding and filtering', () => {
  it('forwards limit, offset, and order across subdomain and path modes', async () => {
    const { env } = createWorkerEnv();
    const nowSpy = vi.spyOn(Date, 'now');

    for (let i = 0; i < 120; i++) {
      nowSpy.mockReturnValue(1000 + i);
      const id = `doc-${String(i).padStart(3, '0')}`;
      const res = await worker.fetch(
        new Request('https://mysite.quick.example.com/__api/db/items', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id, idx: i }),
        }),
        env,
      );
      expect(res.status).toBe(201);
    }
    nowSpy.mockRestore();

    // Default GET returns the first 100 documents in ASC order.
    const defaultRes = await worker.fetch(
      new Request('https://mysite.quick.example.com/__api/db/items'),
      env,
    );
    expect(defaultRes.status).toBe(200);
    const defaultBody = (await defaultRes.json()) as { docs: { id: string; idx: number }[] };
    expect(defaultBody.docs).toHaveLength(100);
    expect(defaultBody.docs[0].id).toBe('doc-000');
    expect(defaultBody.docs[99].id).toBe('doc-099');

    // Forwarding ?limit=500 returns all 120 documents without truncation.
    const allRes = await worker.fetch(
      new Request('https://mysite.quick.example.com/__api/db/items?limit=500'),
      env,
    );
    expect(allRes.status).toBe(200);
    const allBody = (await allRes.json()) as { docs: { id: string }[] };
    expect(allBody.docs).toHaveLength(120);
    expect(allBody.docs[119].id).toBe('doc-119');

    // Pagination + desc order works identically in subdomain and path modes.
    const subPage = await worker.fetch(
      new Request('https://mysite.quick.example.com/__api/db/items?limit=10&offset=15&order=desc'),
      env,
    );
    expect(subPage.status).toBe(200);
    const subBody = (await subPage.json()) as { docs: { id: string }[] };
    expect(subBody.docs.map((d) => d.id)).toEqual([
      'doc-104',
      'doc-103',
      'doc-102',
      'doc-101',
      'doc-100',
      'doc-099',
      'doc-098',
      'doc-097',
      'doc-096',
      'doc-095',
    ]);

    const pathPage = await worker.fetch(
      new Request('https://openquick.matt.workers.dev/mysite/__api/db/items?limit=10&offset=15&order=desc'),
      env,
    );
    expect(pathPage.status).toBe(200);
    expect(await pathPage.json()).toEqual(subBody);

    // Case-insensitive order=DESC.
    const upperOrder = await worker.fetch(
      new Request('https://mysite.quick.example.com/__api/db/items?limit=2&order=DESC'),
      env,
    );
    expect(upperOrder.status).toBe(200);
    const upperBody = (await upperOrder.json()) as { docs: { id: string }[] };
    expect(upperBody.docs.map((d) => d.id)).toEqual(['doc-119', 'doc-118']);
  });

  it('evaluates typed filters, special keys, id filters, and multi-key filters accurately', async () => {
    const { env } = createWorkerEnv();
    const nowSpy = vi.spyOn(Date, 'now');

    const seeds: Array<{ ts: number; doc: Record<string, unknown> }> = [
      {
        ts: 1000,
        doc: {
          id: 'd-bool-true',
          monitored: true,
          rank: 1,
          channelId: 'C1',
          note: null,
          'team-name': 'alpha',
          'a.b': 'dot',
          'a"b': 'quote',
        },
      },
      {
        ts: 1000,
        doc: {
          id: 'd-bool-false',
          monitored: false,
          rank: 0,
          channelId: 'C1',
          'team-name': 'alpha',
        },
      },
      {
        ts: 2000,
        doc: {
          id: 'd-num-one',
          monitored: 1,
          rank: true,
          channelId: 123,
          note: 'present',
          'team-name': 'alpha',
        },
      },
      {
        ts: 3000,
        doc: {
          id: 'd-str-one',
          monitored: 0,
          rank: '1',
          channelId: 'C1',
          note: null,
          'team-name': 'alpha',
        },
      },
      {
        ts: 4000,
        doc: {
          id: 'd-doc-042',
          monitored: true,
          rank: 1,
          channelId: 'C1',
          'team-name': 'beta',
        },
      },
    ];

    for (const seed of seeds) {
      nowSpy.mockReturnValue(seed.ts);
      const res = await worker.fetch(
        new Request('https://mysite.quick.example.com/__api/db/records', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(seed.doc),
        }),
        env,
      );
      expect(res.status).toBe(201);
    }
    nowSpy.mockRestore();

    const queryIds = async (qs: string) => {
      const res = await worker.fetch(
        new Request(`https://mysite.quick.example.com/__api/db/records?${qs}`),
        env,
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { docs: { id: string }[] };
      return body.docs.map((d) => d.id);
    };

    // Booleans must not match numeric 1/0.
    expect(await queryIds(`filter=${encodeURIComponent(JSON.stringify({ monitored: true }))}`)).toEqual([
      'd-bool-true',
      'd-doc-042',
    ]);
    expect(await queryIds(`filter=${encodeURIComponent(JSON.stringify({ monitored: false }))}`)).toEqual([
      'd-bool-false',
    ]);

    // Numbers must not match boolean true or string "1".
    expect(await queryIds(`filter=${encodeURIComponent(JSON.stringify({ rank: 1 }))}`)).toEqual([
      'd-bool-true',
      'd-doc-042',
    ]);

    // Strings must not match numeric values.
    expect(await queryIds(`filter=${encodeURIComponent(JSON.stringify({ channelId: 'C1' }))}`)).toEqual([
      'd-bool-false',
      'd-bool-true',
      'd-str-one',
      'd-doc-042',
    ]);
    expect(await queryIds(`filter=${encodeURIComponent(JSON.stringify({ channelId: '123' }))}`)).toEqual([]);

    // Explicit null must match JSON null only (not missing fields).
    expect(await queryIds(`filter=${encodeURIComponent(JSON.stringify({ note: null }))}`)).toEqual([
      'd-bool-true',
      'd-str-one',
    ]);

    // Hyphenated, dotted, and quoted keys.
    expect(await queryIds(`filter=${encodeURIComponent(JSON.stringify({ 'team-name': 'alpha' }))}`)).toEqual([
      'd-bool-false',
      'd-bool-true',
      'd-num-one',
      'd-str-one',
    ]);
    expect(await queryIds(`filter=${encodeURIComponent(JSON.stringify({ 'a.b': 'dot' }))}`)).toEqual([
      'd-bool-true',
    ]);
    expect(await queryIds(`filter=${encodeURIComponent(JSON.stringify({ 'a"b': 'quote' }))}`)).toEqual([
      'd-bool-true',
    ]);

    // id filters map to SQL id column (non-string id returns empty).
    expect(await queryIds(`filter=${encodeURIComponent(JSON.stringify({ id: 'd-doc-042' }))}`)).toEqual([
      'd-doc-042',
    ]);
    expect(await queryIds(`filter=${encodeURIComponent(JSON.stringify({ id: 123 }))}`)).toEqual([]);

    // Multi-key filter combined with order=desc, limit, and offset.
    expect(
      await queryIds(
        `order=desc&limit=1&offset=1&filter=${encodeURIComponent(JSON.stringify({ channelId: 'C1', 'team-name': 'alpha' }))}`,
      ),
    ).toEqual(['d-bool-true']);
  });

  it('enforces limit/offset bounds and validates filter payloads', async () => {
    const { env } = createWorkerEnv();
    const nowSpy = vi.spyOn(Date, 'now');

    for (let i = 0; i < 1005; i++) {
      nowSpy.mockReturnValue(5000 + i);
      const res = await worker.fetch(
        new Request('https://mysite.quick.example.com/__api/db/bulk', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: `b-${String(i).padStart(4, '0')}` }),
        }),
        env,
      );
      expect(res.status).toBe(201);
    }
    nowSpy.mockRestore();

    // Negative, zero, and non-numeric limits safely fall back to 100.
    for (const badLimit of ['-1', '0', 'abc']) {
      const res = await worker.fetch(
        new Request(`https://mysite.quick.example.com/__api/db/bulk?limit=${badLimit}`),
        env,
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { docs: { id: string }[] };
      expect(body.docs).toHaveLength(100);
    }

    // Excessive limits clamp to 1000.
    const maxRes = await worker.fetch(
      new Request('https://mysite.quick.example.com/__api/db/bulk?limit=5000'),
      env,
    );
    expect(maxRes.status).toBe(200);
    const maxBody = (await maxRes.json()) as { docs: { id: string }[] };
    expect(maxBody.docs).toHaveLength(1000);
    expect(maxBody.docs[999].id).toBe('b-0999');

    // Fractional positive limits floor, clamping sub-1 positive limits to 1.
    const floorRes = await worker.fetch(
      new Request('https://mysite.quick.example.com/__api/db/bulk?limit=3.9'),
      env,
    );
    expect(floorRes.status).toBe(200);
    expect(((await floorRes.json()) as { docs: unknown[] }).docs).toHaveLength(3);

    const subOneRes = await worker.fetch(
      new Request('https://mysite.quick.example.com/__api/db/bulk?limit=0.5'),
      env,
    );
    expect(subOneRes.status).toBe(200);
    expect(((await subOneRes.json()) as { docs: unknown[] }).docs).toHaveLength(1);

    // Negative offset clamps to 0.
    const negOffsetRes = await worker.fetch(
      new Request('https://mysite.quick.example.com/__api/db/bulk?limit=2&offset=-10'),
      env,
    );
    expect(negOffsetRes.status).toBe(200);
    const negOffsetBody = (await negOffsetRes.json()) as { docs: { id: string }[] };
    expect(negOffsetBody.docs.map((d) => d.id)).toEqual(['b-0000', 'b-0001']);

    // Extreme finite offsets clamp to MAX_SAFE_INTEGER instead of failing SQLite binding.
    const hugeOffsetRes = await worker.fetch(
      new Request('https://mysite.quick.example.com/__api/db/bulk?limit=2&offset=1e20'),
      env,
    );
    expect(hugeOffsetRes.status).toBe(200);
    expect(((await hugeOffsetRes.json()) as { docs: unknown[] }).docs).toEqual([]);

    // Invalid filter payloads return 400.
    const invalidFilters = [
      'not-json',
      'null',
      JSON.stringify([1, 2]),
      JSON.stringify('abc'),
      JSON.stringify({ nested: { a: 1 } }),
      JSON.stringify({ arr: [1] }),
    ];
    for (const raw of invalidFilters) {
      const res = await worker.fetch(
        new Request(`https://mysite.quick.example.com/__api/db/bulk?filter=${encodeURIComponent(raw)}`),
        env,
      );
      expect(res.status).toBe(400);
    }
  });
});
