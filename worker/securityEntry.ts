import appWorker from "./appEntry";
import { handleOAuthMcpRoute } from "./oauthMcpRoutes";
import { handleSocialRoute } from "./socialRoutes";
import { handleCompatRoute } from "./compatRoutes";
import { handlePaymentRoute } from "./paymentRoutes";
import { handleRecurringBillingRoute } from "./recurringBillingRoutes";
import { handleGrowthRoute } from "./growthRoutes";
import { handleBookAiRoute } from "./bookAiRoutes";
import { handleBookDetailRoute } from "./bookDetailRoutes";
import { handleCatalogRoute } from "./catalogRoutes";
import { handleAudioRoute } from "./audioRoutes";
import { handleAdminRoute } from "./adminRoutes";
import { handleAdminOpsRoute } from "./adminOpsRoutes";
import { handleAdminGscRoute } from "./adminGscRoutes";
import { handleCutoverAdminRoute } from "./cutoverAdminRoutes";
import { handleCutoverFeatureRoute } from "./cutoverFeatureRoutes";
import { handleAdminAiRoute } from "./adminAiRoutes";
import { handleAdminContentAiRoute } from "./adminContentAiRoutes";
import { handleAdminMediaAiRoute } from "./adminMediaAiRoutes";
import { handleSitemapDataRoute } from "./sitemapRoutes";
import { handleSubjectiveMasteryRoute } from "./subjectiveMasteryRoutes";
import { getPersonalEntitlement, PersonalAuthError, type PersonalEntitlementEnv } from './personalEntitlement';
import { checkMutationOrigin, requireAdminRouter } from "./sessionSecurity";
import { blocksLegacyPersonalRouteForSupabase } from './newAuthIsolation';
import {
  ANON_WRITE_IP_LIMIT,
  ANON_WRITE_WINDOW_SECONDS,
  PERSONAL_WRITE_USER_LIMIT,
  PUBLIC_READ_IP_LIMIT,
  PUBLIC_READ_WINDOW_SECONDS,
  SOCIAL_WRITE_USER_LIMIT,
  WRITE_WINDOW_SECONDS,
  anonWriteIpKey,
  checkRateLimit,
  clientIp,
  isPublicRead,
  personalWriteUserKey,
  readIpKey,
  socialWriteUserKey,
  writeBucketFor,
} from "./rateLimit";

type D1 = any;
type Env = {
  AUTH_SUPABASE_URL?: PersonalEntitlementEnv['AUTH_SUPABASE_URL'];
  AUTH_SUPABASE_PUBLISHABLE_KEY?: PersonalEntitlementEnv['AUTH_SUPABASE_PUBLISHABLE_KEY'];
  ASSETS: { fetch(request: Request): Promise<Response> };
  DB?: D1;
  BOOK_COVERS?: any;
  BOOK_ASSETS?: any;
  BOOKNOMICS_ENV?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GOOGLE_SEARCH_CONSOLE_API_KEY?: string;
  RAZORPAY_KEY_ID?: string;
  RAZORPAY_KEY_SECRET?: string;
  LOVABLE_API_KEY?: string;
  GEMINI_API_KEY?: string;
  XAI_API_KEY?: string;
  ELEVENLABS_API_KEY?: string;
};

type SafeUser = { id: string; email: string; display_name: string | null; avatar_url: string | null };
const SESSION_COOKIE = "__Host-bn_session";
const encoder = new TextEncoder();
const PREMIUM_FIELDS = ["action_system", "practice_tracker", "reflection_questions", "real_life_example"] as const;

const json = (data: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(data), {
    ...init,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...init.headers },
  });

const cookies = (request: Request) => {
  const result = new Map<string, string>();
  for (const part of (request.headers.get("cookie") || "").split(";")) {
    const [rawKey, ...rest] = part.trim().split("=");
    if (rawKey) result.set(rawKey, decodeURIComponent(rest.join("=")));
  }
  return result;
};

const sha256 = async (value: string) => {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
};

async function currentUser(request: Request, db: D1): Promise<SafeUser | null> {
  const token = cookies(request).get(SESSION_COOKIE);
  if (!token) return null;
  const tokenHash = await sha256(token);
  const row = await db.prepare(
    `SELECT u.id, u.email, u.display_name, u.avatar_url
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND datetime(s.expires_at) > datetime('now') LIMIT 1`,
  ).bind(tokenHash).first();
  return row ? row as SafeUser : null;
}

// Rate limits (audit F-02/F-04/F-05, 2026-12-22): light per-IP limit on
// public reads, modest per-user limits on social/personal writes, per-IP
// on the two anonymous writes. Called once in fetch(), after the Origin
// check and the admin guard (both cheap, no D1) and before any handler, so
// a limited request costs exactly one D1 upsert. Returns a 429 response
// when the request is over its limit, otherwise null. Auth routes keep
// their own limiter (Fix 2), billing its own in recurringBillingRoutes,
// admin/AI/mastery/book-requests theirs, and the Razorpay webhook is never
// limited. If D1 is unavailable the check is skipped — the handlers 503
// anyway. See worker/rateLimit.ts for the paths, limits and rationale.
async function checkApiRateLimit(request: Request, env: Env): Promise<Response | null> {
  if (!env.DB) return null;
  const tooMany = (retryAfterSeconds: number) =>
    json({ error: "Too many requests. Try again later." }, { status: 429, headers: { "retry-after": String(retryAfterSeconds) } });

  if (isPublicRead(request)) {
    const limited = await checkRateLimit(env.DB, readIpKey(clientIp(request)), PUBLIC_READ_IP_LIMIT, PUBLIC_READ_WINDOW_SECONDS);
    if (!limited.allowed) return tooMany(limited.retryAfterSeconds);
    return null;
  }

  const bucket = writeBucketFor(request);
  if (!bucket) return null;
  if (bucket === "anon") {
    const action = new URL(request.url).pathname === "/api/affiliate-click" ? "affiliate-click" as const : "access-log" as const;
    const limited = await checkRateLimit(env.DB, anonWriteIpKey(action, clientIp(request)), ANON_WRITE_IP_LIMIT, ANON_WRITE_WINDOW_SECONDS);
    if (!limited.allowed) return tooMany(limited.retryAfterSeconds);
    return null;
  }

  // User-keyed writes: a request with no session is not limited here —
  // the handler returns 401 before doing any work, so logged-out spam
  // costs almost nothing (currentUser returns null without a cookie,
  // before any query).
  const user = await currentUser(request, env.DB);
  if (!user) return null;
  const key = bucket === "social" ? socialWriteUserKey(user.id) : personalWriteUserKey(user.id);
  const limit = bucket === "social" ? SOCIAL_WRITE_USER_LIMIT : PERSONAL_WRITE_USER_LIMIT;
  const limited = await checkRateLimit(env.DB, key, limit, WRITE_WINDOW_SECONDS);
  if (!limited.allowed) return tooMany(limited.retryAfterSeconds);
  return null;
}

async function premiumSummary(request: Request, env: Env, bookId: string) {
  if (!env.DB) return json({ error: "D1 binding not configured" }, { status: 503 });
  if (!/^[0-9a-f-]{36}$/i.test(bookId)) return json({ error: "Bad book id" }, { status: 400 });
  let premium = false;
  try {
    const personal = await getPersonalEntitlement(request, env);
    if (personal) premium = personal.premium;
    else {
      const user = await currentUser(request, env.DB);
      if (!user) return json({ error: "Authentication required" }, { status: 401 });
      const sub = await env.DB.prepare(
        `SELECT 1 AS ok FROM subscriptions WHERE user_id = ? AND status = 'active'
         AND (expires_at IS NULL OR datetime(expires_at) > datetime('now')) LIMIT 1`,
      ).bind(user.id).first();
      premium = Boolean(sub);
    }
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : 'Membership lookup failed' },
      { status: error instanceof PersonalAuthError ? error.status : 503 });
  }
  if (!premium) return json({ error: "Premium subscription required" }, { status: 403 });
  const row = await env.DB.prepare(
    `SELECT action_system, practice_tracker, reflection_questions, real_life_example
     FROM books WHERE id = ? AND is_draft = 0 AND status IN ('published','published_noindex') LIMIT 1`,
  ).bind(bookId).first();
  if (!row) return json({ error: "Book not found" }, { status: 404 });
  return json({ data: row });
}

async function stripPremiumFields(response: Response) {
  if (!response.ok || !response.headers.get("content-type")?.includes("application/json")) return response;
  const payload = await response.json().catch(() => null) as any;
  if (!payload?.data || Array.isArray(payload.data) || typeof payload.data !== "object") return response;
  for (const field of PREMIUM_FIELDS) delete payload.data[field];
  const headers = new Headers(response.headers);
  headers.set("content-type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(payload), { status: response.status, headers });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const requestUrl = new URL(request.url);
    if (requestUrl.hostname === "booknomics.com") {
      requestUrl.hostname = "www.booknomics.com";
      return Response.redirect(requestUrl.toString(), 308);
    }

    if (blocksLegacyPersonalRouteForSupabase(request)) {
      return json({ error: 'This personal feature is not yet connected to your new Supabase account. Your older Cloudflare data has not been changed.' }, { status: 409 });
    }

    // Fix 3 (audit M-02): CSRF Origin/Referer check for cookie-authenticated
    // mutations on /api/auth/* and /api/admin/*. SameSite=Lax was the only
    // defence; this is the second layer. Requests with no Origin and no
    // Referer (server-to-server: Razorpay webhooks, MCP clients, curl) are
    // allowed — only a request that *claims* a cross-site browser origin
    // is rejected. GETs and non-auth/admin paths are unaffected.
    const originRejection = checkMutationOrigin(request);
    if (originRejection) return originRejection;

    // Fix 3 (audit L-05): router-level admin guard. Every admin handler
    // already calls its own requireAdmin first, but the routers did not
    // gate — a future handler added without its own check would be
    // exposed. This runs once here, for any /api/admin/* request, so the
    // per-handler check is the second layer. POST /api/admin/access-log
    // is exempt: it intentionally logs denied/unauthenticated attempts.
    const adminRejection = await requireAdminRouter(request, env.DB);
    if (adminRejection) return adminRejection;

    const rateLimited = await checkApiRateLimit(request, env);
    if (rateLimited) return rateLimited;

    const oauthMcp = await handleOAuthMcpRoute(request, env);
    if (oauthMcp) return oauthMcp;

    const recurringPayment = await handleRecurringBillingRoute(request, env);
    if (recurringPayment) return recurringPayment;

    const payment = await handlePaymentRoute(request, env);
    if (payment) return payment;

    const growth = await handleGrowthRoute(request, env);
    if (growth) return growth;

    const cutoverFeature = await handleCutoverFeatureRoute(request, env);
    if (cutoverFeature) return cutoverFeature;

    const subjectiveMastery = await handleSubjectiveMasteryRoute(request, env);
    if (subjectiveMastery) return subjectiveMastery;

    const bookAi = await handleBookAiRoute(request, env);
    if (bookAi) return bookAi;

    const bookDetail = await handleBookDetailRoute(request, env);
    if (bookDetail) return bookDetail;

    const catalog = await handleCatalogRoute(request, env);
    if (catalog) return catalog;

    const audio = await handleAudioRoute(request, env);
    if (audio) return audio;

    const admin = await handleAdminRoute(request, env);
    if (admin) return admin;

    const adminOps = await handleAdminOpsRoute(request, env);
    if (adminOps) return adminOps;

    const adminGsc = await handleAdminGscRoute(request, env);
    if (adminGsc) return adminGsc;

    const cutoverAdmin = await handleCutoverAdminRoute(request, env);
    if (cutoverAdmin) return cutoverAdmin;

    const adminAi = await handleAdminAiRoute(request, env);
    if (adminAi) return adminAi;

    const adminContentAi = await handleAdminContentAiRoute(request, env);
    if (adminContentAi) return adminContentAi;

    const adminMediaAi = await handleAdminMediaAiRoute(request, env);
    if (adminMediaAi) return adminMediaAi;

    const sitemapData = await handleSitemapDataRoute(request, env);
    if (sitemapData) return sitemapData;

    const compat = await handleCompatRoute(request, env);
    if (compat) return compat;
    const social = await handleSocialRoute(request, env);
    if (social) return social;

    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/premium-summary/") && request.method === "GET") {
      return premiumSummary(request, env, decodeURIComponent(url.pathname.slice("/api/premium-summary/".length)));
    }
    if (url.pathname.startsWith("/api/books/") && request.method === "GET") {
      return stripPremiumFields(await appWorker.fetch(request, env as any));
    }
    return appWorker.fetch(request, env as any);
  },
};
