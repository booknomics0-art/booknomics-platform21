import { describe, expect, it, vi } from 'vitest';
import { handleAdminRoute } from '../worker/adminRoutes';

function mockDb() {
  const statements: string[] = [];
  const binds: unknown[][] = [];
  const db = {
    prepare: vi.fn((sql: string) => {
      statements.push(sql);
      return {
        bind: (...values: unknown[]) => {
          binds.push(values);
          return {
            first: async () => {
              if (sql.includes('FROM sessions')) return { id: 'admin-user-id', email: 'admin@example.com' };
              if (sql.includes('FROM user_roles')) return { ok: 1 };
              return null;
            },
            all: async () => ({ results: [] }),
          };
        },
      };
    }),
  };
  return { db, statements, binds };
}

async function callAdmin(path: string) {
  const { db, statements, binds } = mockDb();
  const result = await handleAdminRoute(
    new Request(`https://www.booknomics.com${path}`, { headers: { cookie: 'bn_session=test-token' } }),
    { DB: db },
  );
  return { result, statements, binds };
}

describe('admin books search (q)', () => {
  it('filters title, author and slug server-side when q is given', async () => {
    const { result, statements, binds } = await callAdmin('/api/admin/books?view=catalog&limit=100&offset=0&q=atomic');
    expect(result?.status).toBe(200);
    const booksSql = statements.find((s) => s.includes('FROM books b'));
    expect(booksSql).toContain('LOWER(b.title) LIKE ?');
    expect(booksSql).toContain('LOWER(b.author) LIKE ?');
    expect(booksSql).toContain('LOWER(b.slug) LIKE ?');
    const bookBinds = binds[statements.indexOf(booksSql!)];
    expect(bookBinds.slice(0, 3)).toEqual(['%atomic%', '%atomic%', '%atomic%']);
  });

  it('adds no LIKE filter when q is absent', async () => {
    const { result, statements } = await callAdmin('/api/admin/books?view=catalog&limit=100&offset=0');
    expect(result?.status).toBe(200);
    expect(statements.some((s) => s.includes('LOWER(b.title) LIKE ?'))).toBe(false);
  });

  it('escapes LIKE wildcards in the search term so they match literally', async () => {
    const { statements, binds } = await callAdmin('/api/admin/books?view=catalog&limit=100&offset=0&q=100%25');
    const booksSql = statements.find((s) => s.includes('FROM books b'));
    const bookBinds = binds[statements.indexOf(booksSql!)];
    expect(bookBinds[0]).toBe('%100\\%%');
  });
});
