import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import securityWorker from "../worker/securityEntry";
import { handleRecurringBillingRoute } from "../worker/recurringBillingRoutes";
import {
  ANON_WRITE_IP_LIMIT,
  BILLING_USER_LIMIT,
  PUBLIC_READ_IP_LIMIT,
  SOCIAL_WRITE_USER_LIMIT,
  checkRateLimit,
  isPublicRead,
  writeBucketFor,
} from "../worker/rateLimit";

// Rate limits (audit F-02/F-03/F-04/F-05, 2026-12-22). The limiter tests
// drive the REAL migrations and real SQLite through a D1 shim, the same
// pattern as tests/auth-session-origin.test.ts — so they check the actual
// SQL, not a re-implementation. The /api/books search-500 fix has its own
// file, tests/search-500-fix.test.ts.

const ORIGIN = "https://www.booknomics.com";
const BOOK_ID = "11111111-2222-3333-4444-555555555555";
const BOOK_SLUG = "how-to-win-friends-and-influence-people-dale-carnegie-summary"; // 58 chars
const SESSION_TOKEN = "test-session-token-2026-12-22";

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

type RecordedBind = { sql: string; params: unknown[] };

function createDb() {
  const sqlite = new DatabaseSync(":memory:");
  for (const file of MIGRATIONS) {
    sqlite.exec(readFileSync(new URL(file, import.meta.url), "utf8"));
  }
  const recorded: RecordedBind[] = [];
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

function seedUserWithSession(db: ReturnType<typeof createDb>) {
  const userId = `user-${randomUUID()}`;
  const now = new Date().toISOString();
  const expires = new Date(Date.now() + 3600_000).toISOString();
  db.sqlite
    .prepare(
      `INSERT INTO users (id, email, password_hash, email_verified, provider, created_at, updated_at)
       VALUES (?, 'user@example.com', 'x', 1, 'email', ?, ?)`,
    )
    .run(userId, now, now);
  const tokenHash = createHash("sha256").update(SESSION_TOKEN).digest("hex");
  db.sqlite
    .prepare(
      `INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(randomUUID(), userId, tokenHash, expires, now);
  return userId;
}

const sessionHeaders = { cookie: `__Host-bn_session=${SESSION_TOKEN}` };
const get = (path: string, headers: Record<string, string> = {}) =>
  new Request(`${ORIGIN}${path}`, { headers });

// --- Fake D1 that mirrors the parameterized-upsert limiter in JS ---------
// The real SQL is verified against real SQLite in the integration tests
// below; this fake only drives the pure checkRateLimit contract (limits,
// windows, Retry-After) without a DB round-trip per assertion.
function createFakeLimiterDb() {
  const rows = new Map<string, { windowStartedAtMs: number; attempts: number }>();
  return {
    rows,
    prepare(sql: string) {
      return {
        bind(...params: unknown[]) {
          return {
            async first<T>() {
              if (sql.includes("INSERT INTO auth_rate_limits")) {
                const [key, modifier, , , limit] = params as [string, string, unknown, unknown, number];
                const windowSeconds = Number(String(modifier).replace("-", "").replace(" seconds", ""));
                const now = Date.now();
                const row = rows.get(key);
                if (!row || now - row.windowStartedAtMs >= windowSeconds * 1000) {
                  rows.set(key, { windowStartedAtMs: now, attempts: 1 });
                  return { attempts: 1 } as T;
                }
                if (row.attempts < limit) {
                  row.attempts += 1;
                  return { attempts: row.attempts } as T;
                }
                return null;
              }
              const [key] = params as [string];
              const row = rows.get(key);
              if (!row) return null;
              const started = new Date(row.windowStartedAtMs).toISOString().replace("T", " ").slice(0, 19);
              return { window_started_at: started } as T;
            },
            async run() {
              return {};
            },
            async all<T>() {
              return { results: [] as T[] };
            },
          };
        },
      };
    },
  };
}

describe("generic rate limiter (worker/rateLimit.ts)", () => {
  it("allows up to the limit, then blocks with a real Retry-After", async () => {
    const db = createFakeLimiterDb() as any;
    for (let i = 0; i < 3; i++) {
      const res = await checkRateLimit(db, "k", 3, 60);
      expect(res.allowed).toBe(true);
    }
    const blocked = await checkRateLimit(db, "k", 3, 60);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBeGreaterThan(0);
    expect(blocked.retryAfterSeconds).toBeLessThanOrEqual(60);
  });

  it("keeps keys independent", async () => {
    const db = createFakeLimiterDb() as any;
    for (let i = 0; i < 2; i++) await checkRateLimit(db, "a", 2, 60);
    expect((await checkRateLimit(db, "a", 2, 60)).allowed).toBe(false);
    expect((await checkRateLimit(db, "b", 2, 60)).allowed).toBe(true);
  });

  it("resets when the window expires", async () => {
    const db = createFakeLimiterDb() as any;
    await checkRateLimit(db, "k", 1, 60);
    expect((await checkRateLimit(db, "k", 1, 60)).allowed).toBe(false);
    const row = db.rows.get("k")!;
    row.windowStartedAtMs = Date.now() - 61_000;
    expect((await checkRateLimit(db, "k", 1, 60)).allowed).toBe(true);
  });
});

describe("request classification (worker/rateLimit.ts)", () => {
  it("treats public reads as reads, and health/session-gated reads as not", () => {
    expect(isPublicRead(get("/api/books"))).toBe(true);
    expect(isPublicRead(get("/api/books/some-slug"))).toBe(true);
    expect(isPublicRead(get("/api/catalog/books"))).toBe(true);
    expect(isPublicRead(get("/api/seo/sitemap-books"))).toBe(true);
    expect(isPublicRead(get("/api/book-detail-data/abc"))).toBe(true);
    expect(isPublicRead(get("/api/health"))).toBe(false);
    expect(isPublicRead(get("/api/auth/session"))).toBe(false);
    expect(isPublicRead(get("/api/library"))).toBe(false);
    expect(isPublicRead(get("/api/me/tier"))).toBe(false);
    expect(isPublicRead(new Request(`${ORIGIN}/api/books`, { method: "POST" }))).toBe(false);
  });

  it("classifies writes into social / personal / anonymous buckets", () => {
    const post = (path: string) => new Request(`${ORIGIN}${path}`, { method: "POST" });
    expect(writeBucketFor(post("/api/social/comments"))).toBe("social");
    expect(writeBucketFor(post("/api/social/reviews"))).toBe("social");
    expect(writeBucketFor(post("/api/book-discussions/vote"))).toBe("social");
    expect(writeBucketFor(post("/api/reading-progress"))).toBe("personal");
    expect(writeBucketFor(post("/api/library/toggle"))).toBe("personal");
    expect(writeBucketFor(post("/api/notes"))).toBe("personal");
    expect(writeBucketFor(post(`/api/learning-paths/${randomUUID()}/enroll`))).toBe("personal");
    expect(writeBucketFor(post("/api/affiliate-click"))).toBe("anon");
    expect(writeBucketFor(post("/api/admin/access-log"))).toBe("anon");
    // Deliberately NOT limited here: auth (own limiter), billing (own
    // limiter), book-requests and mastery (own limiters), admin routes.
    expect(writeBucketFor(post("/api/auth/login"))).toBeNull();
    expect(writeBucketFor(post("/api/payments/razorpay/subscribe"))).toBeNull();
    expect(writeBucketFor(post("/api/book-requests"))).toBeNull();
    expect(writeBucketFor(post("/api/mastery"))).toBeNull();
    expect(writeBucketFor(post("/api/admin/books"))).toBeNull();
    expect(writeBucketFor(get("/api/social/comments"))).toBeNull();
  });
});

describe("recurring-billing per-user limit (audit F-03)", () => {
  it("allows 10 subscribe attempts per hour, then 429s with Retry-After", async () => {
    const db = createDb();
    seedUserWithSession(db);
    const env = { DB: db } as any;
    const subscribe = () =>
      handleRecurringBillingRoute(
        new Request(`${ORIGIN}/api/payments/razorpay/subscribe`, {
          method: "POST",
          headers: { ...sessionHeaders, "content-type": "application/json" },
          body: JSON.stringify({ plan: "weekly" }),
        }),
        env,
      );
    const statuses: (number | undefined)[] = [];
    for (let i = 0; i < 10; i++) statuses.push((await subscribe())?.status);
    // No Razorpay credentials in the test env, so the handler itself 503s
    // — but the limiter debits before the handler, which is the point.
    expect(statuses.every((s) => s === 503)).toBe(true);
    const blocked = await subscribe();
    expect(blocked?.status).toBe(429);
    expect(blocked?.headers.get("retry-after")).toBeTruthy();
  });

  it("does not limit the subscription read or the webhook", async () => {
    const db = createDb();
    seedUserWithSession(db);
    const env = { DB: db, RAZORPAY_WEBHOOK_SECRET: "local-test-secret" } as any;
    for (let i = 0; i < BILLING_USER_LIMIT + 1; i++) {
      const res = await handleRecurringBillingRoute(
        new Request(`${ORIGIN}/api/payments/razorpay/subscription`, { headers: sessionHeaders }),
        env,
      );
      expect(res?.status).toBe(200);
    }
    const webhook = await handleRecurringBillingRoute(
      new Request(`${ORIGIN}/api/payments/razorpay/webhook`, {
        method: "POST",
        headers: { "x-razorpay-signature": "bad" },
        body: JSON.stringify({ event: "subscription.charged" }),
      }),
      env,
    );
    expect(webhook?.status).toBe(401);
  });
});

describe("public-read per-IP limit via securityEntry (audit F-02)", () => {
  it("allows 120 reads/min per IP, then 429s; another IP is unaffected; /api/health is never limited", async () => {
    const db = createDb();
    seedBook(db);
    const env = { DB: db } as any;
    const ip = { "cf-connecting-ip": "203.0.113.7" };
    for (let i = 0; i < PUBLIC_READ_IP_LIMIT; i++) {
      const res = await securityWorker.fetch(get("/api/books", ip), env);
      expect(res.status).toBe(200);
    }
    const blocked = await securityWorker.fetch(get("/api/books", ip), env);
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("retry-after")).toBeTruthy();

    const otherIp = await securityWorker.fetch(get("/api/books", { "cf-connecting-ip": "203.0.113.8" }), env);
    expect(otherIp.status).toBe(200);

    for (let i = 0; i < PUBLIC_READ_IP_LIMIT + 10; i++) {
      const res = await securityWorker.fetch(get("/api/health", ip), env);
      expect(res.status).toBe(200);
    }
  });
});

describe("write limits via securityEntry (audit F-04/F-05)", () => {
  it("allows 30 social writes/hour per user, then 429s", async () => {
    const db = createDb();
    seedBook(db);
    seedUserWithSession(db);
    const env = { DB: db } as any;
    const comment = () =>
      securityWorker.fetch(
        new Request(`${ORIGIN}/api/social/comments`, {
          method: "POST",
          headers: { ...sessionHeaders, "content-type": "application/json", "cf-connecting-ip": "203.0.113.9" },
          body: JSON.stringify({ book_id: BOOK_ID, content: "A thoughtful comment" }),
        }),
        env,
      );
    for (let i = 0; i < SOCIAL_WRITE_USER_LIMIT; i++) {
      const res = await comment();
      expect(res.status).toBe(201);
    }
    const blocked = await comment();
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("retry-after")).toBeTruthy();
  });

  it("allows 60 anonymous affiliate clicks/hour per IP, then 429s", async () => {
    const db = createDb();
    seedBook(db);
    const env = { DB: db } as any;
    const click = (ip: string) =>
      securityWorker.fetch(
        new Request(`${ORIGIN}/api/affiliate-click`, {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": ip },
          body: JSON.stringify({ book_id: BOOK_ID, source: "amazon" }),
        }),
        env,
      );
    for (let i = 0; i < ANON_WRITE_IP_LIMIT; i++) {
      const res = await click("203.0.113.10");
      expect(res.status).toBe(200);
    }
    const blocked = await click("203.0.113.10");
    expect(blocked.status).toBe(429);
    const otherIp = await click("203.0.113.11");
    expect(otherIp.status).toBe(200);
  });
});
