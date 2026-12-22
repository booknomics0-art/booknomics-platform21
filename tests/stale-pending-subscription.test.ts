import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleRecurringBillingRoute } from "../worker/recurringBillingRoutes";

// Stale-pending fix: a `pending` (or `creating`) subscription whose Razorpay
// mandate was never authorised must stop blocking new purchases once it is
// older than 48h. Live case: a Monthly `pending` mandate from 2026-11-07
// (sub_TxBkmUbG3Gnybx, no payment, no expiry) still returned 409 on
// 2026-12-22, over a month later.
//
// The D1 shim runs the REAL migrations (0001 core + 0008 Razorpay recurring,
// including the unique partial index idx_recurring_pending_per_user) against
// real SQLite, then drives the REAL billing route handler with a stubbed
// Razorpay API, so the tests check the actual SQL — including the index
// interaction — not a re-implementation.

const MIGRATIONS = [
  "../cloudflare/migrations/0001_core.sql",
  "../cloudflare/migrations/0008_razorpay_recurring.sql",
  // 0010: the billing rate limiter (audit F-03) debits the shared
  // auth_rate_limits counter table before dispatching subscribe/confirm/
  // manage, so the table must exist in the shim even though the tests
  // below never hit the limit itself.
  "../cloudflare/migrations/0010_auth_rate_limits.sql",
];

function createDb() {
  const sqlite = new DatabaseSync(":memory:");
  for (const file of MIGRATIONS) {
    sqlite.exec(readFileSync(new URL(file, import.meta.url), "utf8"));
  }
  return {
    sqlite,
    prepare(sql: string) {
      return {
        bind(...params: unknown[]) {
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

const ORIGIN = "https://www.booknomics.com";
const TOKEN = "test-session-token";
const PLAN_ID = "plan_MonthlyTest123";

function seedUserWithSession(db: ReturnType<typeof createDb>) {
  const userId = "user-stale-pending-test";
  const now = new Date().toISOString();
  db.sqlite
    .prepare(
      `INSERT INTO users (id, email, password_hash, email_verified, provider, created_at, updated_at)
       VALUES (?, ?, ?, 1, 'email', ?, ?)`,
    )
    .run(userId, "stale-pending@example.com", "unused-hash", now, now);
  const tokenHash = createHash("sha256").update(TOKEN).digest("hex");
  const expires = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  db.sqlite
    .prepare(
      `INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run("session-stale-pending-test", userId, tokenHash, expires, now);
  return userId;
}

function seedSubscription(
  db: ReturnType<typeof createDb>,
  userId: string,
  row: { id: string; status: string; createdHoursAgo: number; razorpayId?: string | null; expiresHoursFromNow?: number | null },
) {
  const created = new Date(Date.now() - row.createdHoursAgo * 60 * 60 * 1000).toISOString();
  const expires =
    row.expiresHoursFromNow === null || row.expiresHoursFromNow === undefined
      ? null
      : new Date(Date.now() + row.expiresHoursFromNow * 60 * 60 * 1000).toISOString();
  db.sqlite
    .prepare(
      `INSERT INTO subscriptions (id, user_id, plan, status, amount, currency,
         razorpay_subscription_id, provider_status, expires_at, created_at, updated_at)
       VALUES (?, ?, 'monthly', ?, 4900, 'INR', ?, 'created', ?, ?, ?)`,
    )
    .run(row.id, userId, row.status, row.razorpayId ?? null, expires, created, created);
}

function stubRazorpay() {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method || "GET"} ${url}`);
      if (url === `https://api.razorpay.com/v1/plans/${PLAN_ID}`) {
        return Response.json({ id: PLAN_ID, period: "monthly", interval: 1, item: { amount: 4900, currency: "INR" } });
      }
      if (url === "https://api.razorpay.com/v1/subscriptions" && init?.method === "POST") {
        return Response.json({ id: "sub_newtest123456", plan_id: PLAN_ID, status: "created" });
      }
      throw new Error("unexpected Razorpay call: " + url);
    },
  );
  return calls;
}

function envFor(db: ReturnType<typeof createDb>) {
  return {
    DB: db as never,
    RAZORPAY_KEY_ID: "rzp_live_test123",
    RAZORPAY_KEY_SECRET: "test-secret",
    RAZORPAY_MONTHLY_PLAN_ID: PLAN_ID,
    RAZORPAY_WEEKLY_PLAN_ID: "plan_WeeklyTest123",
  };
}

async function subscribe(db: ReturnType<typeof createDb>) {
  return handleRecurringBillingRoute(
    new Request(`${ORIGIN}/api/payments/razorpay/subscribe`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: ORIGIN,
        cookie: `__Host-bn_session=${encodeURIComponent(TOKEN)}`,
      },
      body: JSON.stringify({ plan: "monthly" }),
    }),
    envFor(db) as never,
  );
}

function subscriptionRows(db: ReturnType<typeof createDb>, userId: string) {
  return db.sqlite
    .prepare("SELECT id, status, razorpay_subscription_id FROM subscriptions WHERE user_id = ? ORDER BY created_at")
    .all(userId) as { id: string; status: string; razorpay_subscription_id: string | null }[];
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("stale pending mandates no longer block a new purchase", () => {
  it("lets a new purchase through when the only pending mandate is stale (45 days old)", async () => {
    const db = createDb();
    const userId = seedUserWithSession(db);
    seedSubscription(db, userId, { id: "old-pending-1", status: "pending", createdHoursAgo: 45 * 24, razorpayId: "sub_stale123456" });
    stubRazorpay();

    const res = await subscribe(db);
    expect(res?.status).toBe(200);
    const body = (await res?.json()) as { subscription_id?: string; key_id?: string };
    expect(body.subscription_id).toBe("sub_newtest123456");
    expect(body.key_id).toBe("rzp_live_test123");

    // The stale row was retired (not deleted) so the unique partial index
    // no longer blocks the new reservation, and the new row is pending.
    const rows = subscriptionRows(db, userId);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ id: "old-pending-1", status: "expired", razorpay_subscription_id: "sub_stale123456" });
    expect(rows[1]).toMatchObject({ status: "pending", razorpay_subscription_id: "sub_newtest123456" });
  });

  it("lets a new purchase through when the only creating reservation is stale (3 days old)", async () => {
    const db = createDb();
    const userId = seedUserWithSession(db);
    seedSubscription(db, userId, { id: "old-creating-1", status: "creating", createdHoursAgo: 3 * 24 });
    stubRazorpay();

    const res = await subscribe(db);
    expect(res?.status).toBe(200);
    const rows = subscriptionRows(db, userId);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ id: "old-creating-1", status: "expired" });
  });

  it("still blocks with 409 when the pending mandate is recent (1 hour old)", async () => {
    const db = createDb();
    const userId = seedUserWithSession(db);
    seedSubscription(db, userId, { id: "recent-pending-1", status: "pending", createdHoursAgo: 1, razorpayId: "sub_recent123456" });
    const calls = stubRazorpay();

    const res = await subscribe(db);
    expect(res?.status).toBe(409);
    expect(calls).toHaveLength(0); // blocked before any Razorpay call
    expect(subscriptionRows(db, userId)).toHaveLength(1);
  });

  it("still blocks with 409 when the creating reservation is recent (10 minutes old)", async () => {
    const db = createDb();
    const userId = seedUserWithSession(db);
    seedSubscription(db, userId, { id: "recent-creating-1", status: "creating", createdHoursAgo: 1 / 6 });
    stubRazorpay();

    const res = await subscribe(db);
    expect(res?.status).toBe(409);
    expect(subscriptionRows(db, userId)).toHaveLength(1);
  });

  it("still blocks with 409 for an active, unexpired subscription", async () => {
    const db = createDb();
    const userId = seedUserWithSession(db);
    seedSubscription(db, userId, {
      id: "active-1", status: "active", createdHoursAgo: 5 * 24,
      razorpayId: "sub_active123456", expiresHoursFromNow: 24 * 20,
    });
    stubRazorpay();

    const res = await subscribe(db);
    expect(res?.status).toBe(409);
    expect(subscriptionRows(db, userId)).toHaveLength(1);
  });
});
