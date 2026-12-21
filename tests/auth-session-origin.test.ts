import { pbkdf2Sync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import entryWorker from "../worker/entry";
import {
  SESSION_COOKIE,
  SESSION_MAX_AGE_SECONDS,
  checkMutationOrigin,
  requireAdminRouter,
} from "../worker/sessionSecurity";

// Fix 3 (audit M-01, M-02, L-02, L-05): session rotation + logout-all,
// Origin check, __Host- cookie, router-level admin guard.
//
// The D1 shim runs the REAL migrations (0010 rate limits, 0011 email
// tokens, 0012 sessions.user_agent) plus the real 0001 core schema
// against real SQLite, then drives the REAL entry worker fetch handler,
// so the tests check the actual SQL and routing — not a re-implementation.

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

function makeRequest(path: string, init: RequestInit = {}) {
  return new Request(`${ORIGIN}${path}`, init);
}

function hashPasswordForTest(password: string) {
  const salt = randomBytes(16);
  const hash = pbkdf2Sync(password, salt, 200_000, 32, "sha256");
  return `pbkdf2_sha256$200000$${salt.toString("base64url")}$${hash.toString("base64url")}`;
}

async function seedVerifiedUser(db: ReturnType<typeof createDb>, email = "user@example.com") {
  const id = `user-${Math.random().toString(36).slice(2)}`;
  const now = new Date().toISOString();
  db.sqlite
    .prepare(
      `INSERT INTO users (id, email, password_hash, email_verified, provider, created_at, updated_at)
       VALUES (?, ?, ?, 1, 'email', ?, ?)`,
    )
    .run(id, email, hashPasswordForTest("CorrectHorse123"), now, now);
  return id;
}

function envFor(db: ReturnType<typeof createDb>) {
  return {
    DB: db as never,
    ASSETS: { fetch: async () => new Response("asset", { status: 404 }) },
  };
}

function cookieValue(setCookie: string | null) {
  if (!setCookie) return null;
  const match = new RegExp(`^${SESSION_COOKIE.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&")}=([^;]+)`).exec(setCookie);
  return match ? decodeURIComponent(match[1]) : null;
}

async function login(db: ReturnType<typeof createDb>, email = "user@example.com") {
  const res = await entryWorker.fetch(
    makeRequest("/api/auth/login", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: ORIGIN,
        "user-agent": "TestAgent/1.0",
      },
      body: JSON.stringify({ email, password: "CorrectHorse123" }),
    }),
    envFor(db) as never,
  );
  return res;
}

async function sessionUser(db: ReturnType<typeof createDb>, token: string) {
  const res = await entryWorker.fetch(
    makeRequest("/api/auth/session", {
      headers: { cookie: `${SESSION_COOKIE}=${encodeURIComponent(token)}` },
    }),
    envFor(db) as never,
  );
  return (await res.json()) as { user: { id: string } | null };
}

describe("Origin check (Fix 3, M-02)", () => {
  it("allows a same-origin POST", () => {
    expect(
      checkMutationOrigin(
        makeRequest("/api/auth/login", { method: "POST", headers: { origin: ORIGIN } }),
      ),
    ).toBeNull();
  });

  it("rejects a cross-origin POST with 403", () => {
    const res = checkMutationOrigin(
      makeRequest("/api/auth/login", { method: "POST", headers: { origin: "https://evil.example" } }),
    );
    expect(res?.status).toBe(403);
  });

  it("rejects Origin: null (sandboxed / opaque origin)", () => {
    const res = checkMutationOrigin(
      makeRequest("/api/admin/books", { method: "POST", headers: { origin: "null" } }),
    );
    expect(res?.status).toBe(403);
  });

  it("allows no Origin with a same-origin Referer (same-origin form posts)", () => {
    expect(
      checkMutationOrigin(
        makeRequest("/api/auth/logout", {
          method: "POST",
          headers: { referer: `${ORIGIN}/dashboard` },
        }),
      ),
    ).toBeNull();
  });

  it("rejects no Origin with a cross-origin Referer", () => {
    const res = checkMutationOrigin(
      makeRequest("/api/auth/logout", {
        method: "POST",
        headers: { referer: "https://evil.example/steal" },
      }),
    );
    expect(res?.status).toBe(403);
  });

  it("allows requests with neither Origin nor Referer (server-to-server)", () => {
    expect(
      checkMutationOrigin(makeRequest("/api/auth/login", { method: "POST" })),
    ).toBeNull();
  });

  it("does not check GETs, and does not check non-auth/admin paths", () => {
    expect(
      checkMutationOrigin(
        makeRequest("/api/auth/google/start", { headers: { origin: "https://evil.example" } }),
      ),
    ).toBeNull();
    expect(
      checkMutationOrigin(
        makeRequest("/api/library/toggle", { method: "POST", headers: { origin: "https://evil.example" } }),
      ),
    ).toBeNull();
  });
});

describe("Admin router guard (Fix 3, L-05)", () => {
  it("does not touch the database for non-admin paths", async () => {
    const throwingDb = {
      prepare() {
        throw new Error("must not hit the database for non-admin paths");
      },
    };
    await expect(
      requireAdminRouter(makeRequest("/api/books"), throwingDb as never),
    ).resolves.toBeNull();
  });

  it("exempts POST /api/admin/access-log (it logs denied attempts)", async () => {
    const throwingDb = {
      prepare() {
        throw new Error("access-log must not be guarded");
      },
    };
    await expect(
      requireAdminRouter(
        makeRequest("/api/admin/access-log", { method: "POST" }),
        throwingDb as never,
      ),
    ).resolves.toBeNull();
  });

  it("returns 401 for an admin route with no session", async () => {
    const db = createDb();
    const res = await requireAdminRouter(makeRequest("/api/admin/books"), db as never);
    expect(res?.status).toBe(401);
  });

  it("returns 403 for a signed-in non-admin, and allows an admin", async () => {
    const db = createDb();
    const userId = await seedVerifiedUser(db);
    const adminId = await seedVerifiedUser(db, "admin@example.com");
    db.sqlite
      .prepare("INSERT INTO user_roles (user_id, role, created_at) VALUES (?, 'admin', ?)")
      .run(adminId, new Date().toISOString());
    const res1 = await login(db);
    const userToken = cookieValue(res1.headers.get("set-cookie"));
    expect(userToken).not.toBeNull();
    const forbidden = await requireAdminRouter(
      makeRequest("/api/admin/books", {
        headers: { cookie: `${SESSION_COOKIE}=${encodeURIComponent(userToken!)}` },
      }),
      db as never,
    );
    expect(forbidden?.status).toBe(403);

    const res2 = await login(db, "admin@example.com");
    const adminToken = cookieValue(res2.headers.get("set-cookie"));
    expect(adminToken).not.toBeNull();
    await expect(
      requireAdminRouter(
        makeRequest("/api/admin/books", {
          headers: { cookie: `${SESSION_COOKIE}=${encodeURIComponent(adminToken!)}` },
        }),
        db as never,
      ),
    ).resolves.toBeNull();
    expect(userId).toBeTruthy();
  });
});

describe("Session rotation + logout-all (Fix 3, M-01)", () => {
  it("sets a __Host- cookie with a 14-day lifetime on login", async () => {
    const db = createDb();
    await seedVerifiedUser(db);
    const res = await login(db);
    expect(res.status).toBe(200);
    const setCookie = res.headers.get("set-cookie") ?? "";
    expect(setCookie.startsWith(`${SESSION_COOKIE}=`)).toBe(true);
    expect(SESSION_COOKIE).toBe("__Host-bn_session");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain("Path=/");
    expect(setCookie).toContain(`Max-Age=${SESSION_MAX_AGE_SECONDS}`);
    expect(SESSION_MAX_AGE_SECONDS).toBe(14 * 24 * 60 * 60);
    expect(setCookie).not.toContain("Domain=");
    // The legacy bn_session cookie is never set on login.
    expect(setCookie.startsWith("bn_session=")).toBe(false);
  });

  it("revokes the previous session on a new login (user decision 2026-12-21)", async () => {
    const db = createDb();
    await seedVerifiedUser(db);
    const first = await login(db);
    const firstToken = cookieValue(first.headers.get("set-cookie"));
    expect(firstToken).not.toBeNull();
    expect((await sessionUser(db, firstToken!)).user).not.toBeNull();

    const second = await login(db);
    const secondToken = cookieValue(second.headers.get("set-cookie"));
    expect(secondToken).not.toBeNull();
    expect(secondToken).not.toBe(firstToken);
    // The old session is dead; the new one works.
    expect((await sessionUser(db, firstToken!)).user).toBeNull();
    expect((await sessionUser(db, secondToken!)).user).not.toBeNull();
  });

  it("stores a 14-day expiry and the user-agent on the session row", async () => {
    const db = createDb();
    await seedVerifiedUser(db);
    const res = await login(db);
    const token = cookieValue(res.headers.get("set-cookie"));
    expect(token).not.toBeNull();
    const row = db.sqlite
      .prepare("SELECT expires_at, user_agent FROM sessions")
      .get() as { expires_at: string; user_agent: string | null };
    const expiresInMs = new Date(row.expires_at).getTime() - Date.now();
    expect(expiresInMs).toBeGreaterThan(13 * 24 * 60 * 60 * 1000);
    expect(expiresInMs).toBeLessThanOrEqual(14 * 24 * 60 * 60 * 1000);
    expect(row.user_agent).toBe("TestAgent/1.0");
  });

  it("lists only the current session, without token values, and logout-all revokes it", async () => {
    const db = createDb();
    await seedVerifiedUser(db);
    const res = await login(db);
    const token = cookieValue(res.headers.get("set-cookie"));
    expect(token).not.toBeNull();
    const cookie = `${SESSION_COOKIE}=${encodeURIComponent(token!)}`;

    const list = await entryWorker.fetch(
      makeRequest("/api/auth/sessions", { headers: { cookie } }),
      envFor(db) as never,
    );
    expect(list.status).toBe(200);
    const body = (await list.json()) as {
      sessions: { id: string; current: boolean; userAgent: string | null }[];
    };
    expect(body.sessions).toHaveLength(1);
    expect(body.sessions[0].current).toBe(true);
    expect(body.sessions[0].userAgent).toBe("TestAgent/1.0");
    expect(JSON.stringify(body)).not.toContain("token_hash");

    const logoutAll = await entryWorker.fetch(
      makeRequest("/api/auth/logout-all", {
        method: "POST",
        headers: { cookie, origin: ORIGIN },
      }),
      envFor(db) as never,
    );
    expect(logoutAll.status).toBe(200);
    expect((await logoutAll.json() as { ok: boolean }).ok).toBe(true);
    expect((await sessionUser(db, token!)).user).toBeNull();
    const after = await entryWorker.fetch(
      makeRequest("/api/auth/sessions", { headers: { cookie } }),
      envFor(db) as never,
    );
    expect(after.status).toBe(401);
  });

  it("logout clears both the __Host- cookie and the legacy bn_session cookie", async () => {
    const db = createDb();
    await seedVerifiedUser(db);
    const res = await login(db);
    const token = cookieValue(res.headers.get("set-cookie"));
    expect(token).not.toBeNull();
    const logout = await entryWorker.fetch(
      makeRequest("/api/auth/logout", {
        method: "POST",
        headers: {
          cookie: `${SESSION_COOKIE}=${encodeURIComponent(token!)}`,
          origin: ORIGIN,
        },
      }),
      envFor(db) as never,
    );
    expect(logout.status).toBe(200);
    const cleared = logout.headers.getSetCookie();
    expect(cleared.some((value) => value.startsWith(`${SESSION_COOKIE}=;`) && value.includes("Max-Age=0"))).toBe(true);
    expect(cleared.some((value) => value.startsWith("bn_session=;") && value.includes("Max-Age=0"))).toBe(true);
    expect((await sessionUser(db, token!)).user).toBeNull();
  });

  it("returns 401 from logout-all and sessions without a session", async () => {
    const db = createDb();
    await seedVerifiedUser(db);
    const logoutAll = await entryWorker.fetch(
      makeRequest("/api/auth/logout-all", { method: "POST", headers: { origin: ORIGIN } }),
      envFor(db) as never,
    );
    expect(logoutAll.status).toBe(401);
    const list = await entryWorker.fetch(makeRequest("/api/auth/sessions"), envFor(db) as never);
    expect(list.status).toBe(401);
  });
});
