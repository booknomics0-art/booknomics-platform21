// General per-key fixed-window rate limiting (audit F-02/F-03/F-04/F-05,
// 2026-12-22). Same atomic-upsert pattern as the auth limiter (Fix 2,
// worker/authRateLimit.ts) and debitAttempt() in subjectiveMasteryRoutes.ts:
// one INSERT ... ON CONFLICT ... RETURNING per debit, so concurrent
// requests cannot slip past the limit together, and no extra rows are
// written per check.
//
// Counters live in the same `auth_rate_limits` D1 table (migration 0010).
// That table is a generic keyed counter table, not auth-specific — keys are
// namespaced per surface (`read:…`, `billing:…`, `write:…`), so no
// migration is needed. A row's window resets in place when it expires, so
// rows only accumulate one per distinct key.
//
// Limits are attempts per window, not failures: every call to a guarded
// route counts, including ones the handler would reject. 429s carry a real
// Retry-After (remaining window time).
//
// Why in-Worker instead of a Cloudflare WAF rate-limiting rule: the
// billing and write limits are per-USER (session), which WAF rules cannot
// express on this plan; one in-Worker mechanism covers all three surfaces,
// works the same in every environment, and is testable in vitest. The cost
// is one D1 upsert per guarded request — the same trade-off the proven auth
// limiter already makes. Public reads stay generous on purpose (see
// PUBLIC_READ_IP_LIMIT): these reads are the site's core, and a limit that
// breaks real browsing is worse than none.

import type { D1Database } from "./authRateLimit";

export type RateLimitResult = { allowed: boolean; retryAfterSeconds: number };

/** Public reads: 120/min per IP, shared across all public read routes. */
export const PUBLIC_READ_IP_LIMIT = 120;
export const PUBLIC_READ_WINDOW_SECONDS = 60;

/** Recurring billing: 10/hour per user on subscribe/confirm/manage. */
export const BILLING_USER_LIMIT = 10;
export const BILLING_WINDOW_SECONDS = 3600;

/** Social content writes: 30/hour per user (reviews, comments, reactions, discussion votes/replies). */
export const SOCIAL_WRITE_USER_LIMIT = 30;
/** Personal writes: 120/hour per user (library, reading progress, notes, habits, goals, referrals, enrollments). */
export const PERSONAL_WRITE_USER_LIMIT = 120;
export const WRITE_WINDOW_SECONDS = 3600;

/** Anonymous writes: 60/hour per IP (affiliate-click, admin access-log). */
export const ANON_WRITE_IP_LIMIT = 60;
export const ANON_WRITE_WINDOW_SECONDS = 3600;

export function readIpKey(ip: string): string {
  return `read:ip:${ip}`;
}

export function billingUserKey(action: "subscribe" | "confirm" | "manage", userId: string): string {
  return `billing:${action}:user:${userId}`;
}

export function socialWriteUserKey(userId: string): string {
  return `write:social:user:${userId}`;
}

export function personalWriteUserKey(userId: string): string {
  return `write:personal:user:${userId}`;
}

export function anonWriteIpKey(action: "affiliate-click" | "access-log", ip: string): string {
  return `write:${action}:ip:${ip}`;
}

/** Client IP for rate limiting. Cloudflare sets cf-connecting-ip on every
 * request; fall back to "unknown" so a missing header still gets one shared
 * (very strict) bucket instead of bypassing the limit. Same as entry.ts. */
export function clientIp(request: Request): string {
  return request.headers.get("cf-connecting-ip") || "unknown";
}

/**
 * Atomically debit one attempt for `key` in the current `windowSeconds`
 * window. Returns allowed=false once `limit` attempts have been used.
 * On denial, retryAfterSeconds is the real remaining window time
 * (1–windowSeconds), so callers can answer with an accurate Retry-After
 * header. The window is passed to SQLite as a single `-N seconds` modifier
 * bind, so the same SQL serves 60-second and 1-hour windows.
 */
export async function checkRateLimit(
  db: D1Database,
  key: string,
  limit: number,
  windowSeconds: number,
): Promise<RateLimitResult> {
  const window = Math.max(1, Math.floor(windowSeconds));
  const modifier = `-${window} seconds`;
  const row = await db
    .prepare(
      `INSERT INTO auth_rate_limits (key, window_started_at, attempts)
       VALUES (?, strftime('%Y-%m-%d %H:%M:%S', 'now'), 1)
       ON CONFLICT(key) DO UPDATE SET
         attempts = CASE WHEN datetime(window_started_at) <= datetime('now', ?)
           THEN 1 ELSE attempts + 1 END,
         window_started_at = CASE WHEN datetime(window_started_at) <= datetime('now', ?)
           THEN strftime('%Y-%m-%d %H:%M:%S', 'now') ELSE window_started_at END
       WHERE datetime(window_started_at) <= datetime('now', ?) OR attempts < ?
       RETURNING attempts`,
    )
    .bind(key, modifier, modifier, modifier, limit)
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
  const retryAfterSeconds = Math.min(Math.max(window - elapsedSeconds, 1), window);
  return { allowed: false, retryAfterSeconds };
}

// ---------------------------------------------------------------------------
// Request classification for the front-door enforcement in securityEntry.
// ---------------------------------------------------------------------------

/** Public (unauthenticated) GET reads. Session-gated reads (/api/library,
 * /api/dashboard, /api/me/*, …) are deliberately NOT here: a scraper cannot
 * call them without a session, and a logged-in user hammering their own
 * dashboard is bounded by auth. /api/health is also excluded — uptime
 * monitors must never 429. /api/auth/session is excluded for the same
 * reason (every page load checks it). */
const PUBLIC_READ_EXACT = new Set([
  "/api/books",
  "/api/categories",
  "/api/catalog/books",
  "/api/catalog/category-directory",
  "/api/seo/sitemap-books",
  "/api/book-modules",
  "/api/book-discussions",
  "/api/book-discussion-replies",
  "/api/book-community-sidebar",
  "/api/community",
  "/api/learning-paths",
  "/api/social/book-meta",
  "/api/social/review-upvotes",
  "/api/social/reactions",
  "/api/social/reviews",
  "/api/social/comments",
  "/api/social/profiles",
]);

const PUBLIC_READ_PREFIXES = [
  "/api/books/",
  "/api/book-detail-data/",
  "/api/book-context/",
  "/api/book-assets/",
  "/api/covers/",
  "/api/learning-paths/",
];

export function isPublicRead(request: Request): boolean {
  if (request.method !== "GET") return false;
  const pathname = new URL(request.url).pathname;
  if (PUBLIC_READ_EXACT.has(pathname)) return true;
  return PUBLIC_READ_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

/** Social content writes — one review/comment/reaction/vote per row created,
 * so spam here is DB bloat and visible to other readers. */
const SOCIAL_WRITE_PATHS: Record<string, Set<string>> = {
  "/api/social/reviews": new Set(["POST", "DELETE"]),
  "/api/social/review-upvote": new Set(["POST"]),
  "/api/social/comments": new Set(["POST"]),
  "/api/social/comment-reaction": new Set(["POST"]),
  "/api/book-discussions/vote": new Set(["POST"]),
  "/api/book-discussions/expert": new Set(["POST"]),
  "/api/book-discussion-replies": new Set(["POST"]),
  "/api/book-reaction": new Set(["POST"]),
};

/** Personal writes — the user's own data. Reading-progress autosaves can
 * legitimately fire often while someone reads, so this bucket is roomier
 * than the social one. */
const PERSONAL_WRITE_PATHS: Record<string, Set<string>> = {
  "/api/library/toggle": new Set(["POST"]),
  "/api/reading-progress": new Set(["POST"]),
  "/api/notes": new Set(["POST", "DELETE"]),
  "/api/habits": new Set(["POST"]),
  "/api/profile/reading-goal": new Set(["POST"]),
  "/api/referrals/claim": new Set(["POST"]),
};

const ENROLL_PATH = /^\/api\/learning-paths\/[^/]+\/enroll$/;

/** Anonymous writes — no session, so the bucket is per IP. */
const ANON_WRITE_PATHS: Record<string, Set<string>> = {
  "/api/affiliate-click": new Set(["POST"]),
  "/api/admin/access-log": new Set(["POST"]),
};

export type WriteBucket = "social" | "personal" | "anon";

/**
 * Which write bucket a request belongs to, or null when it is not a
 * guarded write. Deliberately NOT covered here (they keep their own
 * limiters, or must never be limited): /api/auth/* (Fix 2 limiter),
 * subscribe/confirm/manage (billing limiter in recurringBillingRoutes),
 * /api/book-requests (5/day), /api/mastery (hourly debit),
 * /api/book-modules/generate (admin + hourly limit), /api/admin/* (admin
 * only — bulk admin work must not 429), the Razorpay webhook (provider
 * events must never be dropped), and MCP routes.
 */
export function writeBucketFor(request: Request): WriteBucket | null {
  const pathname = new URL(request.url).pathname;
  const methods = SOCIAL_WRITE_PATHS[pathname];
  if (methods?.has(request.method)) return "social";
  const personal = PERSONAL_WRITE_PATHS[pathname];
  if (personal?.has(request.method)) return "personal";
  if (ENROLL_PATH.test(pathname) && (request.method === "POST" || request.method === "DELETE")) return "personal";
  const anon = ANON_WRITE_PATHS[pathname];
  if (anon?.has(request.method)) return "anon";
  return null;
}
