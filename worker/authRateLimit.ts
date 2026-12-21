// Auth rate limiting (security Fix 2, 2026-12-20; audit H-02).
// Per-IP + per-email fixed-window limiting for the auth routes in entry.ts:
// /api/auth/login, /api/auth/signup and /api/auth/google/start.
//
// Counters live in the dedicated `auth_rate_limits` D1 table — never in
// admin_access_logs (audit M-06: the old check-then-insert rateLimit() has a
// TOCTOU race and pollutes the audit trail). Each attempt is debited with a
// single atomic upsert, the same pattern as debitAttempt() in
// subjectiveMasteryRoutes.ts: concurrent requests cannot slip past the limit
// together, and no extra rows are written per check.
//
// Limits are attempts per 60-second window, not failures: every call to a
// guarded route counts, including successful logins. 10/min per IP stops one
// client hammering many accounts; 5/min per email stops distributed guessing
// against a single account. No CAPTCHA in this fix (decided later).

/** Minimal shape of the Cloudflare D1 binding used here (prepare/bind/first). */
export type D1PreparedStatement = {
  bind: (...args: (string | number)[]) => {
    first: <T>() => Promise<T | null>;
  };
};
export type D1Database = { prepare: (query: string) => D1PreparedStatement };

export const AUTH_RATE_LIMIT_WINDOW_SECONDS = 60;

export const AUTH_RATE_LIMITS = {
  loginIp: 10,
  loginEmail: 5,
  signupIp: 10,
  signupEmail: 5,
  googleStartIp: 10,
  // Fix 1: verification / reset endpoints. Same 60-second window.
  // verify + reset are token-guessing vectors, so they get an IP bucket;
  // forgot + resend also get a per-email bucket so one address cannot be
  // spammed with emails (the response is generic either way).
  verifyIp: 10,
  forgotIp: 10,
  forgotEmail: 5,
  resetIp: 10,
  resendIp: 10,
  resendEmail: 5,
} as const;

const encoder = new TextEncoder();

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Opaque counter key for one IP address. The raw IP stays in the key so a blocked IP is visible in ops. */
export function authIpKey(
  scope: "login" | "signup" | "google-start" | "verify" | "forgot" | "reset" | "resend",
  ip: string,
): string {
  return `auth:${scope}:ip:${ip}`;
}

/** Opaque counter key for one email address. The email is SHA-256 hashed — it is never stored in plaintext. */
export async function authEmailKey(scope: "login" | "signup" | "forgot" | "resend", email: string): Promise<string> {
  return `auth:${scope}:email:${await sha256Hex(email.trim().toLowerCase())}`;
}

export type AuthRateLimitResult = { allowed: boolean; retryAfterSeconds: number };

/**
 * Atomically debit one attempt for `key` in the current 60-second window.
 * Returns allowed=false once `limit` attempts have been used in the window.
 * On denial, retryAfterSeconds is the real remaining window time (1–60s),
 * so callers can answer with an accurate `Retry-After` header.
 */
export async function checkAuthRateLimit(db: D1Database, key: string, limit: number): Promise<AuthRateLimitResult> {
  const row = await db
    .prepare(
      `INSERT INTO auth_rate_limits (key, window_started_at, attempts)
       VALUES (?, strftime('%Y-%m-%d %H:%M:%S', 'now'), 1)
       ON CONFLICT(key) DO UPDATE SET
         attempts = CASE WHEN datetime(window_started_at) <= datetime('now', '-60 seconds')
           THEN 1 ELSE attempts + 1 END,
         window_started_at = CASE WHEN datetime(window_started_at) <= datetime('now', '-60 seconds')
           THEN strftime('%Y-%m-%d %H:%M:%S', 'now') ELSE window_started_at END
       WHERE datetime(window_started_at) <= datetime('now', '-60 seconds') OR attempts < ?
       RETURNING attempts`,
    )
    .bind(key, limit)
    .first<{ attempts: number }>();
  if (row) return { allowed: true, retryAfterSeconds: 0 };

  // Blocked: read the live window so Retry-After is the real remaining time.
  const current = await db
    .prepare("SELECT window_started_at FROM auth_rate_limits WHERE key = ? LIMIT 1")
    .bind(key)
    .first<{ window_started_at: string }>();
  const startedMs = current?.window_started_at
    ? Date.parse(String(current.window_started_at).replace(" ", "T") + "Z")
    : NaN;
  const elapsedSeconds = Number.isFinite(startedMs) ? Math.floor((Date.now() - startedMs) / 1000) : 0;
  const retryAfterSeconds = Math.min(
    Math.max(AUTH_RATE_LIMIT_WINDOW_SECONDS - elapsedSeconds, 1),
    AUTH_RATE_LIMIT_WINDOW_SECONDS,
  );
  return { allowed: false, retryAfterSeconds };
}
