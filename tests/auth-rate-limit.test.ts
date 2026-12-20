import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AUTH_RATE_LIMIT_WINDOW_SECONDS,
  authEmailKey,
  authIpKey,
  checkAuthRateLimit,
} from "../worker/authRateLimit";

// Minimal fake D1 that mirrors the auth_rate_limits upsert in
// worker/authRateLimit.ts: one atomic INSERT ... ON CONFLICT ... RETURNING
// per debit, with a fixed 60-second window. It evaluates the same
// CASE/WHERE logic in JS so the tests check the limiter's control flow
// (allow up to the limit, block past it, reset after the window) rather
// than re-implementing SQL semantics loosely.
type LimitRow = { windowStartedAtMs: number; attempts: number };

function createFakeDb() {
  const rows = new Map<string, LimitRow>();
  return {
    rows,
    prepare(sql: string) {
      const isInsert = sql.includes("INSERT INTO auth_rate_limits");
      const isSelect = sql.includes("SELECT window_started_at FROM auth_rate_limits");
      return {
        bind(...params: unknown[]) {
          return {
            async first() {
              const now = Date.now();
              if (isInsert) {
                const [key, limit] = params as [string, number];
                const row = rows.get(key);
                const windowExpired = !row || row.windowStartedAtMs <= now - 60_000;
                if (row && !windowExpired && row.attempts >= limit) return null;
                if (!row || windowExpired) {
                  rows.set(key, { windowStartedAtMs: now, attempts: 1 });
                  return { attempts: 1 };
                }
                row.attempts += 1;
                return { attempts: row.attempts };
              }
              if (isSelect) {
                const [key] = params as [string];
                const row = rows.get(key);
                if (!row) return null;
                const iso = new Date(row.windowStartedAtMs).toISOString();
                return { window_started_at: `${iso.slice(0, 10)} ${iso.slice(11, 19)}` };
              }
              throw new Error(`unexpected SQL in fake D1: ${sql.slice(0, 60)}`);
            },
          };
        },
      };
    },
  };
}

describe("auth rate limiting (Fix 2)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-20T10:00:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("allows up to the limit, then blocks with a Retry-After of 1–60s", async () => {
    const db = createFakeDb();
    const key = authIpKey("login", "203.0.113.7");
    for (let i = 0; i < 5; i += 1) {
      expect((await checkAuthRateLimit(db as never, key, 5)).allowed).toBe(true);
    }
    const blocked = await checkAuthRateLimit(db as never, key, 5);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(blocked.retryAfterSeconds).toBeLessThanOrEqual(AUTH_RATE_LIMIT_WINDOW_SECONDS);
  });

  it("allows again once the 60-second window has passed", async () => {
    const db = createFakeDb();
    const key = authIpKey("login", "203.0.113.7");
    for (let i = 0; i < 5; i += 1) await checkAuthRateLimit(db as never, key, 5);
    expect((await checkAuthRateLimit(db as never, key, 5)).allowed).toBe(false);
    vi.advanceTimersByTime(61_000);
    const again = await checkAuthRateLimit(db as never, key, 5);
    expect(again.allowed).toBe(true);
    expect(again.retryAfterSeconds).toBe(0);
  });

  it("tracks IP and email keys independently", async () => {
    const db = createFakeDb();
    const ipKey = authIpKey("login", "203.0.113.7");
    const emailKey = await authEmailKey("login", "victim@example.com");
    for (let i = 0; i < 5; i += 1) await checkAuthRateLimit(db as never, ipKey, 10);
    // Email counter is untouched by the IP attempts.
    expect((await checkAuthRateLimit(db as never, emailKey, 5)).allowed).toBe(true);
    expect(db.rows.get(emailKey)?.attempts).toBe(1);
    expect(db.rows.get(ipKey)?.attempts).toBe(5);
  });

  it("never stores the raw email in the key", async () => {
    const key = await authEmailKey("login", "Victim@Example.com");
    expect(key).not.toContain("victim");
    expect(key).not.toContain("example.com");
    expect(key.startsWith("auth:login:email:")).toBe(true);
    // Same email, different casing, maps to the same key.
    expect(await authEmailKey("login", "victim@example.com")).toBe(key);
  });

  it("uses different scopes for login, signup and google-start", () => {
    expect(authIpKey("login", "1.2.3.4")).not.toBe(authIpKey("signup", "1.2.3.4"));
    expect(authIpKey("login", "1.2.3.4")).not.toBe(authIpKey("google-start", "1.2.3.4"));
  });
});
