import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import indexWorker from "../worker/index";

// /api/books search 500 fix (audit, 2026-12-22).
//
// Live cause, proven from Worker Observability logs + live probes:
// D1 caps LIKE/GLOB patterns at 50 bytes — a 49-char query (pattern 51
// bytes) threw "LIKE or GLOB pattern too complex: SQLITE_ERROR" and 500ed
// on real user slugs, while 48 chars (50 bytes) worked. A second bug in
// the same handler: non-numeric limit/offset bound NaN to D1, which threw
// SQLITE_MISMATCH ("datatype mismatch") and 500ed too.
//
// Fix: buildSearchLikePattern() truncates the LIKE pattern to <= 48 bytes
// (by UTF-8 bytes, not characters) and escapes LIKE wildcards; limit/
// offset are sanitized with Number.isFinite fallbacks. The tests drive the
// REAL migrations and real SQLite through a D1 shim, the same pattern as
// tests/auth-session-origin.test.ts — and they assert the bound LIKE
// pattern's byte length directly, which is the exact invariant D1 needs.

const ORIGIN = "https://www.booknomics.com";
const BOOK_ID = "11111111-2222-3333-4444-555555555555";
const BOOK_SLUG = "how-to-win-friends-and-influence-people-dale-carnegie-summary"; // 58 chars

const MIGRATIONS = [
  "../cloudflare/migrations/0001_core.sql",
  "../cloudflare/migrations/0002_admin_seo.sql",
  "../cloudflare/migrations/0003_google_auth.sql",
  "../cloudflare/migrations/0004_rewrite_legacy_urls.sql",
  "../cloudflare/migrations/0005_referrals.sql",
  "../cloudflare/migrations/0006_cutover_features.sql",
  "../cloudflare/migrations/0007_oauth_mcp.sql",
  "../cloudflare/migrations/0008_razorpay_recurring.sql",
  "../cloudflare/migrations/0009_subjective_assessment_rate_limit.sql",
  "../cloudflare/migrations/0010_auth_rate_limits.sql",
  "../cloudflare/migrations/0011_auth_email_tokens.sql",
  "../cloudflare/migrations/0012_sessions_user_agent.sql",
];

function createDb() {
  const sqlite = new DatabaseSync(":memory:");
  for (const file of MIGRATIONS) {
    sqlite.exec(readFileSync(new URL(file, import.meta.url), "utf8"));
  }
  const recorded: { sql: string; params: unknown[] }[] = [];
  return {
    sqlite,
    recorded,
    prepare(sql: string) {
      return {
        bind(...params: unknown[]) {
          recorded.push({ sql, params });
          return {
            async first<T>() {
              const row = sqlite.prepare(sql).get(...(params as never[])) as T | undefined;
              return row ?? null;
            },
            async run() {
              sqlite.prepare(sql).run(...(params as never[]));
              return {};
            },
            async all<T>() {
              const rows = sqlite.prepare(sql).all(...(params as never[])) as T[];
              return { results: rows };
            },
          };
        },
      };
    },
  };
}

function seedBook(db: ReturnType<typeof createDb>) {
  const now = new Date().toISOString();
  db.sqlite
    .prepare(
      `INSERT INTO books (id, slug, seo_slug, title, author, category, language, is_draft, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'en', 0, 'published', ?)`,
    )
    .run(BOOK_ID, BOOK_SLUG, BOOK_SLUG, "How to Win Friends and Influence People", "Dale Carnegie", "Self-Help", now);
}

function likeBinds(db: ReturnType<typeof createDb>): string[] {
  return db.recorded
    .filter((r) => r.sql.includes("LIKE"))
    .flatMap((r) => r.params.filter((p) => typeof p === "string" && p.startsWith("%"))) as string[];
}

describe("/api/books search 500 fix (D1 LIKE pattern cap)", () => {
  it("returns 200 for the 58-char slug that 500ed live, with LIKE patterns <= 48 bytes", async () => {
    const db = createDb();
    seedBook(db);
    const res = await indexWorker.fetch(
      new Request(`${ORIGIN}/api/books?q=${BOOK_SLUG}&sort=az`),
      { DB: db } as any,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { slug: string }[] };
    expect(body.data.some((b) => b.slug === BOOK_SLUG)).toBe(true);

    const binds = likeBinds(db);
    expect(binds.length).toBeGreaterThan(0);
    const encoder = new TextEncoder();
    for (const bind of binds) {
      expect(encoder.encode(bind).length).toBeLessThanOrEqual(48);
    }
  });

  it("treats % and _ in the query literally instead of as wildcards", async () => {
    const db = createDb();
    seedBook(db);
    const res = await indexWorker.fetch(
      new Request(`${ORIGIN}/api/books?q=100%_friends`),
      { DB: db } as any,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: unknown[] };
    expect(body.data).toHaveLength(0);
  });

  it("returns 200 with defaults for non-numeric limit/offset instead of a 500", async () => {
    const db = createDb();
    seedBook(db);
    const res = await indexWorker.fetch(
      new Request(`${ORIGIN}/api/books?q=how&limit=abc&offset=abc`),
      { DB: db } as any,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { limit: number; offset: number };
    expect(body.limit).toBe(24);
    expect(body.offset).toBe(0);
  });

  it("caps limit at 100 and floors offset at 0", async () => {
    const db = createDb();
    seedBook(db);
    const res = await indexWorker.fetch(
      new Request(`${ORIGIN}/api/books?limit=999&offset=-5`),
      { DB: db } as any,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { limit: number; offset: number };
    expect(body.limit).toBe(100);
    expect(body.offset).toBe(0);
  });

  it("truncates a long multi-byte query by bytes, not characters", async () => {
    const db = createDb();
    seedBook(db);
    const res = await indexWorker.fetch(
      new Request(`${ORIGIN}/api/books?q=${encodeURIComponent("क".repeat(30))}`),
      { DB: db } as any,
    );
    expect(res.status).toBe(200);
    const encoder = new TextEncoder();
    for (const bind of likeBinds(db)) {
      expect(encoder.encode(bind).length).toBeLessThanOrEqual(48);
    }
  });
});
