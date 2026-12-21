// Session hardening (security Fix 3, 2026-12-21; audit M-01, M-02, L-02, L-05).
//
// Shared by worker/entry.ts, worker/index.ts and worker/securityEntry.ts so
// the cookie name, session lifetime and the Origin/admin guards cannot drift
// between the ~21 duplicated session helpers in this codebase. The other
// route files keep their own SESSION_COOKIE const (the codebase pattern),
// but they all read the same literal value defined here.
//
// Behaviour changes in this module (all documented in PR #132):
// - The session cookie is now `__Host-bn_session` (was `bn_session`). The
//   __Host- prefix binds the cookie to this host: it can only be set over
//   HTTPS, with Path=/ and no Domain attribute, so a compromised subdomain
//   cannot plant/overwrite it. Every user signs in again once after deploy
//   — the old `bn_session` cookie is ignored by the server after this.
// - New sessions live 14 days (was 30), fixed expiry, no sliding refresh.
//   Sessions already in D1 keep their stored expires_at (up to 30 days).
// - Login creates a session AND revokes all previous sessions for that
//   user (user decision 2026-12-21): signing in on one device signs the
//   user out everywhere else. See createRotatedSession().

export const SESSION_COOKIE = "__Host-bn_session";
export const LEGACY_SESSION_COOKIE = "bn_session";
export const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 14; // 14 days

// Minimal D1 shape (same structural type as worker/authRateLimit.ts) —
// no `any`: every worker file aliases D1 to `any`, but this new module
// can do better without losing anything.
export type D1Database = {
  prepare: (query: string) => {
    bind: (...args: (string | number | null)[]) => {
      first: <T>() => Promise<T | null>;
      run: () => Promise<unknown>;
      all: <T>() => Promise<{ results: T[] }>;
    };
  };
};
type D1 = D1Database;

const encoder = new TextEncoder();

const json = (data: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(data), {
    ...init,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...init.headers,
    },
  });

/** Set-Cookie value for a session token. __Host- prefix requirements (Secure, Path=/, no Domain) are all met. */
export function sessionCookieHeader(token: string, maxAge: number = SESSION_MAX_AGE_SECONDS): string {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}

/**
 * Build a JSON response carrying several Set-Cookie headers. The local
 * json() helper spreads init.headers as a plain object, which silently
 * drops a Headers instance (and would collapse duplicate Set-Cookie
 * values) — so multi-cookie responses must be built directly.
 */
export function jsonWithSetCookies(data: unknown, cookieValues: string[]): Response {
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  for (const value of cookieValues) headers.append("set-cookie", value);
  return new Response(JSON.stringify(data), { headers });
}

/** Clear both the new __Host- cookie and the legacy bn_session cookie (deploy hygiene: old cookies linger up to 30 days otherwise). */
export function clearSessionCookieHeaders(): string[] {
  return [
    `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`,
    `${LEGACY_SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`,
  ];
}

const randomToken = (bytes = 32) => {
  const data = new Uint8Array(bytes);
  crypto.getRandomValues(data);
  let binary = "";
  for (const byte of data) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
};

const sha256 = async (value: string) => {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
};

/**
 * Create a session and revoke every previous session for the user (audit
 * M-01, user decision 2026-12-21). The new row is inserted FIRST and the
 * old rows deleted after, so a failed insert never leaves the user signed
 * out everywhere with no session. Only the SHA-256 hash is stored; the
 * user-agent is stored truncated (<=500 chars) so GET /api/auth/sessions
 * can show which device a session belongs to. Requires migration 0012
 * (sessions.user_agent) — run it on D1 BEFORE deploying this code.
 */
export async function createRotatedSession(
  db: D1,
  userId: string,
  request?: Request,
): Promise<{ sessionToken: string; maxAge: number }> {
  const sessionToken = randomToken(48);
  const tokenHash = await sha256(sessionToken);
  const sessionId = crypto.randomUUID();
  const maxAge = SESSION_MAX_AGE_SECONDS;
  const now = new Date().toISOString();
  const expiresAt = new Date(Date.now() + maxAge * 1000).toISOString();
  const userAgent = (request?.headers.get("user-agent") || "").slice(0, 500) || null;
  await db
    .prepare(
      "INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at, user_agent) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(sessionId, userId, tokenHash, expiresAt, now, userAgent)
    .run();
  // Revoke everything else for this user (login signs out other devices).
  await db.prepare("DELETE FROM sessions WHERE user_id = ? AND id != ?").bind(userId, sessionId).run();
  return { sessionToken, maxAge };
}

const MUTATION_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
// Origin check scope (audit M-02): cookie-authenticated mutations. Personal
// mutations (/api/library, /api/reading-progress, ...) stay SameSite-only
// for now — see the PR note.
const ORIGIN_CHECKED_PREFIXES = ["/api/auth/", "/api/admin/"];

/**
 * CSRF Origin/Referer check (audit M-02). SameSite=Lax was the only defence;
 * a compromised subdomain or a future GET mutation could bypass it.
 *
 * Rule, for POST/PUT/PATCH/DELETE on /api/auth/* and /api/admin/*:
 * - Origin header present: it must equal the request origin exactly
 *   ("null" never matches). Browsers always send Origin on fetch/XHR POSTs.
 * - Origin absent, Referer present: the Referer's origin must match (covers
 *   same-origin form posts, which may omit Origin).
 * - Neither present: allowed — server-to-server callers (Razorpay webhooks,
 *   MCP clients, curl) send neither header. This is deliberate: the check
 *   only ever blocks a request that *claims* a cross-site browser origin.
 * - Returns a 403 Response on mismatch, null when allowed or not applicable
 *   (GET/HEAD/OPTIONS, or a path outside the checked prefixes).
 *
 * This does NOT replace SameSite=Lax; it is a second layer. It also does
 * not apply to the Google OAuth callback (GET) or to /api/auth/google/start.
 */
export function checkMutationOrigin(request: Request): Response | null {
  if (!MUTATION_METHODS.has(request.method)) return null;
  const pathname = new URL(request.url).pathname;
  if (!ORIGIN_CHECKED_PREFIXES.some((prefix) => pathname.startsWith(prefix))) return null;
  const origin = new URL(request.url).origin;
  const headerOrigin = request.headers.get("origin");
  if (headerOrigin !== null) {
    if (headerOrigin !== origin) {
      return json({ error: "Cross-origin request rejected" }, { status: 403 });
    }
    return null;
  }
  const referer = request.headers.get("referer");
  if (referer !== null) {
    let refererOrigin: string;
    try {
      refererOrigin = new URL(referer).origin;
    } catch {
      return json({ error: "Cross-origin request rejected" }, { status: 403 });
    }
    if (refererOrigin !== origin) {
      return json({ error: "Cross-origin request rejected" }, { status: 403 });
    }
  }
  return null;
}

/**
 * Router-level admin guard (audit L-05). Every admin handler already calls
 * its own requireAdmin first, but the routers themselves did not gate — a
 * future handler added without its own check would be exposed. This guard
 * runs once at the top of the live entry (worker/securityEntry.ts) for any
 * /api/admin/* request, so the per-handler check becomes the second layer.
 *
 * Exempt: POST /api/admin/access-log — it intentionally logs denied and
 * unauthenticated attempts (returning ok:true), so gating it would break
 * its purpose. Returns null when the path is not an admin route (no DB
 * hit), otherwise a 503/401/403 Response or null when the caller is admin.
 */
export async function requireAdminRouter(request: Request, db: D1): Promise<Response | null> {
  const pathname = new URL(request.url).pathname;
  if (!pathname.startsWith("/api/admin/")) return null;
  if (pathname === "/api/admin/access-log" && request.method === "POST") return null;
  if (!db) return json({ error: "D1 binding not configured" }, { status: 503 });
  const token = (request.headers.get("cookie") || "")
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${SESSION_COOKIE}=`))
    ?.slice(SESSION_COOKIE.length + 1);
  if (!token) return json({ error: "Authentication required" }, { status: 401 });
  const user = await db
    .prepare(
      `SELECT u.id FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND datetime(s.expires_at) > datetime('now') LIMIT 1`,
    )
    .bind(await sha256(decodeURIComponent(token)))
    .first<{ id: string }>();
  if (!user) return json({ error: "Authentication required" }, { status: 401 });
  const role = await db
    .prepare("SELECT 1 AS ok FROM user_roles WHERE user_id = ? AND role = 'admin' LIMIT 1")
    .bind(user.id)
    .first();
  if (!role) return json({ error: "Admin access required" }, { status: 403 });
  return null;
}
