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

import { SiteDO } from '../src/index';
import type { Env } from '../src/env';

function createRecordingSql({ existingStorageColumns = false } = {}) {
  const queries: Array<{ query: string; bindings: unknown[] }> = [];

  const cursor = (rows: Record<string, unknown>[] = []) => ({
    toArray: () => rows,
    one: () => rows[0],
    rowsWritten: 0,
    [Symbol.iterator]: () => rows[Symbol.iterator](),
  });

  const sql = {
    queries,
    exec(query: string, ...bindings: unknown[]) {
      queries.push({ query: query.trim(), bindings });
      if (existingStorageColumns && /^ALTER TABLE \w+ ADD COLUMN storage /.test(query.trim())) {
        throw new Error('duplicate column name: storage');
      }
      return cursor([]);
    },
  };

  return sql;
}

function createSiteDO(options?: { existingStorageColumns?: boolean }) {
  const sql = createRecordingSql(options);
  const ctx = {
    storage: { sql },
    setWebSocketAutoResponse: () => {},
    getWebSockets: () => [],
  } as unknown as DurableObjectState;
  const site = new SiteDO(ctx, {} as Env);
  return { site, sql };
}

describe('SiteDO documents created_at index', () => {
  it('creates idx_documents_col_created right after the documents table in initSchema', () => {
    const { sql } = createSiteDO();
    const ddl = sql.queries[0]?.query ?? '';
    const tableIdx = ddl.indexOf(
      'CREATE TABLE IF NOT EXISTS documents(collection TEXT NOT NULL, id TEXT NOT NULL, json TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(collection, id));',
    );
    const indexIdx = ddl.indexOf(
      'CREATE INDEX IF NOT EXISTS idx_documents_col_created ON documents(collection, created_at, id);',
    );

    expect(tableIdx).toBeGreaterThanOrEqual(0);
    expect(indexIdx).toBeGreaterThan(tableIdx);
  });

  it('keeps initSchema idempotent when upgrading an existing database', () => {
    const { sql } = createSiteDO({ existingStorageColumns: true });
    const ddl = sql.queries[0]?.query ?? '';

    expect(ddl).toContain(
      'CREATE INDEX IF NOT EXISTS idx_documents_col_created ON documents(collection, created_at, id);',
    );
    // Both ALTER TABLE statements threw duplicate column errors and were caught.
    expect(sql.queries.filter((q) => q.query.startsWith('ALTER TABLE '))).toHaveLength(2);
  });

  it('issues list queries matching the (collection, created_at, id) index key order', async () => {
    const { site, sql } = createSiteDO();

    const ascRes = await site.fetch(new Request('https://do/db/items'));
    expect(ascRes.status).toBe(200);
    const ascQuery = sql.queries.at(-1);
    expect(ascQuery?.query).toBe(
      'SELECT id, json, created_at, updated_at FROM documents WHERE collection = ? ORDER BY created_at ASC, id ASC LIMIT ? OFFSET ?',
    );
    expect(ascQuery?.bindings).toEqual(['items', 100, 0]);

    const descRes = await site.fetch(new Request('https://do/db/items?order=desc&limit=10&offset=5'));
    expect(descRes.status).toBe(200);
    const descQuery = sql.queries.at(-1);
    expect(descQuery?.query).toBe(
      'SELECT id, json, created_at, updated_at FROM documents WHERE collection = ? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?',
    );
    expect(descQuery?.bindings).toEqual(['items', 10, 5]);
  });
});
