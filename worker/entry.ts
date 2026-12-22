import baseWorker from "./index";
import {
  AUTH_RATE_LIMITS,
  authEmailKey,
  authIpKey,
  checkAuthRateLimit,
} from "./authRateLimit";
import {
  consumeAuthEmailToken,
  issueAuthEmailToken,
} from "./authTokens";
import {
  resetEmailContent,
  sendTransactionalEmail,
  verificationEmailContent,
  type MailerEnv,
} from "./email";
import {
  SESSION_COOKIE,
  clearSessionCookieHeaders,
  createRotatedSession,
  jsonWithSetCookies,
  sessionCookieHeader,
} from "./sessionSecurity";

type D1 = any;
type Env = {
  ASSETS: { fetch(request: Request): Promise<Response> };
  DB?: D1;
  BOOK_COVERS?: any;
  BOOK_ASSETS?: any;
  BOOKNOMICS_ENV?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  // Fix 1: Cloudflare Email Sending binding (send_email "EMAIL" in
  // wrangler.jsonc) + optional EMAIL_FROM wrangler var. Both are optional
  // so the Worker still boots without them — email just cannot be sent
  // (sendTransactionalEmail reports sent:false instead of throwing).
  EMAIL?: MailerEnv["EMAIL"];
  EMAIL_FROM?: string;
};

const OAUTH_COOKIE = "bn_oauth_state";
const encoder = new TextEncoder();
// Workers runtime cap: crypto.subtle.deriveBits() (PBKDF2) rejects iteration
// counts above 100,000 with NotSupportedError ("Pbkdf2 failed: iteration
// counts above 100000 are not supported"). 200,000 made every email signup
// throw before the users INSERT (live 500 / error 1101, 2026-12-22). 100,000
// is the highest count the runtime allows.
const PASSWORD_ITERATIONS = 100_000;

const json = (data: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(data), {
    ...init,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...init.headers,
    },
  });

const cookies = (request: Request) => {
  const result = new Map<string, string>();
  for (const part of (request.headers.get("cookie") || "").split(";")) {
    const [rawKey, ...rest] = part.trim().split("=");
    if (rawKey) result.set(rawKey, decodeURIComponent(rest.join("=")));
  }
  return result;
};

// Client IP for rate limiting. Cloudflare sets cf-connecting-ip on every
// request; fall back to "unknown" so a missing header still gets one shared
// (very strict) bucket instead of bypassing the limit.
const clientIp = (request: Request) => request.headers.get("cf-connecting-ip") || "unknown";

// Security Fix 2: auth rate-limit denial. The Retry-After value is the real
// remaining window time (1–60s), computed by checkAuthRateLimit.
const authRateLimited = (retryAfterSeconds: number) =>
  json(
    { error: "Too many attempts. Try again later." },
    { status: 429, headers: { "retry-after": String(retryAfterSeconds) } },
  );

// Fix 1: issue a verification token and email the link. Returns whether
// the email was accepted for sending. A mail failure never throws — the
// account is still created (unverified) and the user can request a new
// link later via POST /api/auth/resend-verification.
async function sendVerificationEmail(env: Env, origin: string, userId: string, email: string): Promise<boolean> {
  const token = await issueAuthEmailToken(env.DB, userId, "verify");
  const content = verificationEmailContent(origin, token);
  const result = await sendTransactionalEmail(env, { to: email, ...content });
  return result.sent;
}

async function sendResetEmail(env: Env, origin: string, userId: string, email: string): Promise<boolean> {
  const token = await issueAuthEmailToken(env.DB, userId, "reset");
  const content = resetEmailContent(origin, token);
  const result = await sendTransactionalEmail(env, { to: email, ...content });
  return result.sent;
}

const randomToken = (bytes = 32) => {
  const data = new Uint8Array(bytes);
  crypto.getRandomValues(data);
  let binary = "";
  for (const byte of data) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
};

const bytesToBase64Url = (bytes: Uint8Array) => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
};

const base64UrlToBytes = (value: string) => {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
};

const sha256 = async (value: string) => {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
};

async function derivePassword(password: string, salt: Uint8Array, iterations: number) {
  const keyMaterial = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    keyMaterial,
    256,
  );
  return new Uint8Array(bits);
}

async function hashPassword(password: string) {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const hash = await derivePassword(password, salt, PASSWORD_ITERATIONS);
  return `pbkdf2_sha256$${PASSWORD_ITERATIONS}$${bytesToBase64Url(salt)}$${bytesToBase64Url(hash)}`;
}

async function verifyPassword(password: string, stored: string | null) {
  if (!stored) return false;
  const [scheme, iterationsRaw, saltRaw, hashRaw] = stored.split("$");
  if (scheme !== "pbkdf2_sha256" || !iterationsRaw || !saltRaw || !hashRaw) return false;
  const iterations = Number(iterationsRaw);
  // Reject counts the Workers runtime cannot derive: deriveBits() throws
  // NotSupportedError above 100,000 iterations, which would surface as a
  // 500 (error 1101) instead of a 401. No production hash uses more than
  // 100,000 (hashPassword only ever writes PASSWORD_ITERATIONS).
  if (!Number.isFinite(iterations) || iterations < 100_000 || iterations > 100_000) return false;
  const salt = base64UrlToBytes(saltRaw);
  const expected = base64UrlToBytes(hashRaw);
  const actual = await derivePassword(password, salt, iterations);
  if (actual.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < actual.length; i += 1) diff |= actual[i] ^ expected[i];
  return diff === 0;
}

const safeReturnTo = (value: string | null) => {
  if (!value || !value.startsWith("/") || value.startsWith("//")) return "/";
  return value.slice(0, 500);
};

// Fix 3 (audit M-01, L-02): session creation lives in
// worker/sessionSecurity.ts now — createRotatedSession() issues a 14-day
// session AND revokes all previous sessions for the user (login signs out
// other devices, user decision 2026-12-21), and sessionCookieHeader()
// sets the __Host-bn_session cookie. The old local helper (30 days, no
// rotation) is deleted, not kept as a second path.

async function handleEmailSignup(request: Request, env: Env) {
  if (!env.DB) return json({ error: "D1 binding not configured" }, { status: 503 });
  const body = await request.json().catch(() => null) as { email?: string; password?: string; name?: string } | null;
  const email = body?.email?.trim().toLowerCase() || "";
  const password = body?.password || "";
  const name = body?.name?.trim().slice(0, 120) || null;

  if (!/^\S+@\S+\.\S+$/.test(email)) return json({ error: "Enter a valid email address" }, { status: 400 });
  if (password.length < 8 || password.length > 200) return json({ error: "Password must be at least 8 characters" }, { status: 400 });

  // Fix 2: rate-limit signup attempts per IP + per email (10/min IP, 5/min
  // email). Checked after validation so malformed 400s don't burn quota.
  // The IP check runs first so a blocked IP never touches the email counter.
  const signupIp = await checkAuthRateLimit(env.DB, authIpKey("signup", clientIp(request)), AUTH_RATE_LIMITS.signupIp);
  if (!signupIp.allowed) return authRateLimited(signupIp.retryAfterSeconds);
  const signupEmail = await checkAuthRateLimit(env.DB, await authEmailKey("signup", email), AUTH_RATE_LIMITS.signupEmail);
  if (!signupEmail.allowed) return authRateLimited(signupEmail.retryAfterSeconds);

  const existing = await env.DB.prepare("SELECT id FROM users WHERE lower(email) = lower(?) LIMIT 1")
    .bind(email)
    .first();
  if (existing) {
    // Fix 1 (audit M-03): one generic message whether the account exists
    // or uses Google sign-in — the two old messages leaked both existence
    // and provider. If the account is unverified, the owner can request a
    // new link via POST /api/auth/resend-verification.
    return json({ error: "An account with this email already exists" }, { status: 409 });
  }

  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const passwordHash = await hashPassword(password);
  // Fix 1 (audit H-01): new email accounts start UNVERIFIED. The old
  // code hardcoded email_verified = 1 with no verification email, so
  // anyone could register any address as "verified" and a later Google
  // sign-in would merge the victim's Google identity onto it.
  await env.DB.prepare(
    `INSERT INTO users (id, email, password_hash, email_verified, provider, created_at, updated_at, display_name, last_sign_in_at)
     VALUES (?, ?, ?, 0, 'email', ?, ?, ?, ?)`,
  )
    .bind(id, email, passwordHash, now, now, name, now)
    .run();
  await env.DB.prepare(
    `INSERT INTO profiles (id, display_name, avatar_url, created_at, streak_count, daily_goal_minutes)
     VALUES (?, ?, NULL, ?, 0, 15)`,
  )
    .bind(id, name, now)
    .run();

  // No session until the email is verified. The verification link goes
  // to the address the user just claimed — only its owner can complete
  // signup. If sending fails (binding missing / domain not onboarded yet),
  // the account still exists unverified and the owner can request a new
  // link later; the response says so honestly via emailSent.
  const emailSent = await sendVerificationEmail(env, new URL(request.url).origin, id, email);
  return json(
    {
      user: { id, email, display_name: name, avatar_url: null, has_password: true },
      emailVerified: false,
      emailSent,
      message: emailSent
        ? "Check your inbox to verify your email address, then sign in."
        : "Account created, but the verification email could not be sent yet. Use 'Resend verification email' on the sign-in page to try again.",
    },
    { status: 201 },
  );
}

async function handleEmailLogin(request: Request, env: Env) {
  if (!env.DB) return json({ error: "D1 binding not configured" }, { status: 503 });
  const body = await request.json().catch(() => null) as { email?: string; password?: string } | null;
  const email = body?.email?.trim().toLowerCase() || "";
  const password = body?.password || "";
  if (!email || !password) return json({ error: "Email and password are required" }, { status: 400 });

  // Fix 2: rate-limit login attempts per IP + per email (10/min IP, 5/min
  // email). Checked before the password check so every attempt counts,
  // including successful logins; the IP check runs first so a blocked IP
  // never touches the email counter.
  const loginIp = await checkAuthRateLimit(env.DB, authIpKey("login", clientIp(request)), AUTH_RATE_LIMITS.loginIp);
  if (!loginIp.allowed) return authRateLimited(loginIp.retryAfterSeconds);
  const loginEmail = await checkAuthRateLimit(env.DB, await authEmailKey("login", email), AUTH_RATE_LIMITS.loginEmail);
  if (!loginEmail.allowed) return authRateLimited(loginEmail.retryAfterSeconds);

  const user = await env.DB.prepare(
    "SELECT id, email, password_hash, email_verified, display_name, avatar_url FROM users WHERE lower(email) = lower(?) LIMIT 1",
  )
    .bind(email)
    .first();
  if (!user || !(await verifyPassword(password, user.password_hash as string | null))) {
    return json({ error: "Invalid email or password" }, { status: 401 });
  }
  // Fix 1: an unverified email account cannot sign in — the password was
  // correct, so this 403 leaks nothing the caller did not already prove.
  // The sign-in page offers "Resend verification email" for this case.
  if (!user.email_verified) {
    return json(
      { error: "Please verify your email address before signing in.", code: "email_not_verified" },
      { status: 403 },
    );
  }

  const now = new Date().toISOString();
  await env.DB.prepare("UPDATE users SET last_sign_in_at = ?, updated_at = ? WHERE id = ?")
    .bind(now, now, user.id)
    .run();
  // Fix 3 (audit M-01): a successful login revokes every previous
  // session for this user — signing in here signs them out everywhere
  // else (user decision 2026-12-21).
  const session = await createRotatedSession(env.DB, String(user.id), request);
  return json(
    { user: { id: user.id, email: user.email, display_name: user.display_name || null, avatar_url: user.avatar_url || null, has_password: true } },
    { headers: { "set-cookie": sessionCookieHeader(session.sessionToken, session.maxAge) } },
  );
}

// Accounts created through Google sign-in (or migrated from the old system)
// have no password_hash, so email/password login can never succeed for them
// and signup refuses the email as "already uses Google sign-in". This lets a
// signed-in user set a Booknomics password on that same account. Changing an
// existing password additionally requires the current password.
async function handleSetPassword(request: Request, env: Env) {
  if (!env.DB) return json({ error: "D1 binding not configured" }, { status: 503 });
  const body = await request.json().catch(() => null) as { password?: string; currentPassword?: string } | null;
  const password = body?.password || "";
  const currentPassword = body?.currentPassword || "";
  if (password.length < 8 || password.length > 200) {
    return json({ error: "Password must be at least 8 characters" }, { status: 400 });
  }

  const token = cookies(request).get(SESSION_COOKIE);
  if (!token) return json({ error: "Sign in first, then set your password" }, { status: 401 });
  const user = await env.DB.prepare(
    `SELECT u.id, u.email, u.display_name, u.avatar_url, u.password_hash
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND datetime(s.expires_at) > datetime('now')
     LIMIT 1`,
  )
    .bind(await sha256(token))
    .first();
  if (!user) return json({ error: "Sign in first, then set your password" }, { status: 401 });

  if (user.password_hash) {
    if (!currentPassword || !(await verifyPassword(currentPassword, user.password_hash as string))) {
      return json({ error: "Current password is incorrect" }, { status: 401 });
    }
    if (password === currentPassword) {
      return json({ error: "New password must be different from the current password" }, { status: 400 });
    }
  }

  const now = new Date().toISOString();
  const passwordHash = await hashPassword(password);
  await env.DB.prepare("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?")
    .bind(passwordHash, now, user.id)
    .run();

  // Sign out every other session; this device stays signed in on a fresh one.
  // (createRotatedSession inserts the new session first, then deletes the
  // rest — same outcome as the old DELETE-then-create, but a failed insert
  // can no longer leave the user signed out everywhere.)
  const session = await createRotatedSession(env.DB, String(user.id), request);
  return json(
    {
      ok: true,
      user: {
        id: user.id,
        email: user.email,
        display_name: user.display_name || null,
        avatar_url: user.avatar_url || null,
        has_password: true,
      },
    },
    { headers: { "set-cookie": sessionCookieHeader(session.sessionToken, session.maxAge) } },
  );
}

async function handleGoogleStart(request: Request, env: Env) {
  if (!env.DB || !env.GOOGLE_CLIENT_ID) return json({ error: "Google OAuth is not configured" }, { status: 503 });

  // Fix 2: rate-limit OAuth starts per IP (10/min). No email is known yet at
  // this step, so only the IP bucket applies. Checked before any oauth_state
  // row is written so a flood cannot fill the table.
  const startIp = await checkAuthRateLimit(env.DB, authIpKey("google-start", clientIp(request)), AUTH_RATE_LIMITS.googleStartIp);
  if (!startIp.allowed) return authRateLimited(startIp.retryAfterSeconds);

  const url = new URL(request.url);
  const state = randomToken(32);
  const stateHash = await sha256(state);
  const returnTo = safeReturnTo(url.searchParams.get("return_to"));
  const expires = new Date(Date.now() + 10 * 60_000).toISOString();

  await env.DB.prepare("DELETE FROM oauth_states WHERE datetime(expires_at) <= datetime('now')").run();
  await env.DB.prepare("INSERT INTO oauth_states (state_hash, return_to, expires_at, created_at) VALUES (?, ?, ?, ?)")
    .bind(stateHash, returnTo, expires, new Date().toISOString())
    .run();

  const redirectUri = `${url.origin}/api/auth/google/callback`;
  const google = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  google.searchParams.set("client_id", env.GOOGLE_CLIENT_ID);
  google.searchParams.set("redirect_uri", redirectUri);
  google.searchParams.set("response_type", "code");
  google.searchParams.set("scope", "openid email profile");
  google.searchParams.set("state", state);
  google.searchParams.set("prompt", "select_account");

  const headers = new Headers({ location: google.toString() });
  headers.append("set-cookie", `${OAUTH_COOKIE}=${encodeURIComponent(state)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600`);
  return new Response(null, { status: 302, headers });
}

async function handleGoogleCallback(request: Request, env: Env) {
  if (!env.DB || !env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
    return json({ error: "Google OAuth is not configured" }, { status: 503 });
  }

  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const cookieState = cookies(request).get(OAUTH_COOKIE);
  if (!code || !state || !cookieState || state !== cookieState) {
    return json({ error: "Invalid OAuth state" }, { status: 400 });
  }

  const stateHash = await sha256(state);
  const stateRow = await env.DB.prepare(
    "SELECT return_to FROM oauth_states WHERE state_hash = ? AND datetime(expires_at) > datetime('now') LIMIT 1",
  )
    .bind(stateHash)
    .first();
  if (!stateRow) return json({ error: "OAuth state expired" }, { status: 400 });
  await env.DB.prepare("DELETE FROM oauth_states WHERE state_hash = ?").bind(stateHash).run();

  const tokenBody = new URLSearchParams({
    code,
    client_id: env.GOOGLE_CLIENT_ID,
    client_secret: env.GOOGLE_CLIENT_SECRET,
    redirect_uri: `${url.origin}/api/auth/google/callback`,
    grant_type: "authorization_code",
  });
  const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: tokenBody,
  });
  if (!tokenResponse.ok) {
    // Surface Google's actual error code (e.g. redirect_uri_mismatch,
    // invalid_client, invalid_grant) instead of an opaque 502; also log it
    // for Workers observability. The body only echoes our own client/URI
    // values, so nothing sensitive is exposed.
    const detail = (await tokenResponse.text()).slice(0, 200);
    console.error(`google token exchange failed: ${tokenResponse.status} ${detail}`);
    return json({ error: "Google token exchange failed", detail }, { status: 502 });
  }
  const tokenData = (await tokenResponse.json()) as { access_token?: string };
  if (!tokenData.access_token) return json({ error: "Google access token missing" }, { status: 502 });

  const profileResponse = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
    headers: { authorization: `Bearer ${tokenData.access_token}` },
  });
  if (!profileResponse.ok) {
    const detail = (await profileResponse.text()).slice(0, 200);
    console.error(`google profile request failed: ${profileResponse.status} ${detail}`);
    return json({ error: "Google profile request failed", detail }, { status: 502 });
  }
  const profile = (await profileResponse.json()) as {
    sub?: string;
    email?: string;
    email_verified?: boolean;
    name?: string;
    picture?: string;
  };
  if (!profile.sub || !profile.email || profile.email_verified !== true) {
    return json({ error: "Verified Google email is required" }, { status: 403 });
  }

  const now = new Date().toISOString();
  // Fix 1 (audit H-01): never merge a Google identity onto an email row
  // by email alone without checking verification first. The old code did
  // `WHERE google_sub = ? OR lower(email) = lower(?)` and linked
  // google_sub onto whatever row matched — so an attacker who pre-registered
  // victim@gmail.com with a password of their choosing would keep password
  // access to the victim's account after the victim signed in with Google.
  // users.email is UNIQUE, so "create a separate row" for the same email
  // is impossible — the safe option is to refuse the merge.
  //
  // 1. Row already linked to this google_sub: normal Google sign-in.
  // 2. Row with this email but NOT verified: refuse (403). The owner
  //    proves the address via the verification link first; only then can
  //    Google link to it. Google has already proved the caller owns the
  //    address, so this message leaks nothing new.
  // 3. Row with this email AND verified: merge, and clear password_hash.
  //    Clearing matters: without it, whoever set the row's password (an
  //    attacker who pre-registered the address) would keep password access
  //    after the merge. The owner can set a fresh password from the
  //    Dashboard or via forgot-password while signed in.
  let user = await env.DB.prepare(
    "SELECT id, email, display_name, avatar_url FROM users WHERE google_sub = ? LIMIT 1",
  )
    .bind(profile.sub)
    .first();

  if (!user) {
    const emailRow = await env.DB.prepare(
      "SELECT id, email, email_verified, display_name, avatar_url FROM users WHERE lower(email) = lower(?) LIMIT 1",
    )
      .bind(profile.email)
      .first();
    if (emailRow && !emailRow.email_verified) {
      return json(
        {
          error: "This email is registered but not verified yet. Check your inbox for the verification link, then sign in with Google again.",
          code: "email_not_verified",
        },
        { status: 403 },
      );
    }
    if (emailRow) {
      await env.DB.prepare(
        `UPDATE users SET google_sub = ?, password_hash = NULL, display_name = COALESCE(?, display_name), avatar_url = COALESCE(?, avatar_url),
         email_verified = 1, provider = 'google', last_sign_in_at = ?, updated_at = ? WHERE id = ?`,
      )
        .bind(profile.sub, profile.name || null, profile.picture || null, now, now, emailRow.id)
        .run();
      user = emailRow;
    }
  }

  if (user) {
    // Already Google-linked (or just merged above): refresh profile fields.
    // The merge UPDATE above already set google_sub / cleared the password;
    // this second UPDATE only refreshes display fields and sign-in time.
    // (For a just-merged row it re-applies the same values harmlessly.)
    await env.DB.prepare(
      `UPDATE users SET google_sub = ?, display_name = COALESCE(?, display_name), avatar_url = COALESCE(?, avatar_url),
       email_verified = 1, last_sign_in_at = ?, updated_at = ? WHERE id = ?`,
    )
      .bind(profile.sub, profile.name || null, profile.picture || null, now, now, user.id)
      .run();
  } else {
    const id = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO users (id, email, email_verified, provider, created_at, updated_at, google_sub, display_name, avatar_url, last_sign_in_at)
       VALUES (?, ?, 1, 'google', ?, ?, ?, ?, ?, ?)`,
    )
      .bind(id, profile.email, now, now, profile.sub, profile.name || null, profile.picture || null, now)
      .run();
    await env.DB.prepare(
      `INSERT OR IGNORE INTO profiles (id, display_name, avatar_url, created_at, streak_count, daily_goal_minutes)
       VALUES (?, ?, ?, ?, 0, 15)`,
    )
      .bind(id, profile.name || null, profile.picture || null, now)
      .run();
    user = { id, email: profile.email, display_name: profile.name || null, avatar_url: profile.picture || null };
  }

  // Fix 3 (audit M-01): Google sign-in is a login too — it revokes the
  // user's previous sessions, like email login does.
  const session = await createRotatedSession(env.DB, String(user.id), request);
  const destination = new URL(safeReturnTo(String(stateRow.return_to || "/")), url.origin);
  const headers = new Headers({ location: destination.toString() });
  headers.append("set-cookie", sessionCookieHeader(session.sessionToken, session.maxAge));
  headers.append("set-cookie", `${OAUTH_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`);
  return new Response(null, { status: 302, headers });
}

// Fix 1 (audit H-01): verify an email signup. The token is consumed
// atomically (single-use, expiry enforced in the same statement); an
// unknown, expired or already-used token gets the same generic 400.
async function handleVerifyEmail(request: Request, env: Env) {
  if (!env.DB) return json({ error: "D1 binding not configured" }, { status: 503 });
  const verifyIp = await checkAuthRateLimit(env.DB, authIpKey("verify", clientIp(request)), AUTH_RATE_LIMITS.verifyIp);
  if (!verifyIp.allowed) return authRateLimited(verifyIp.retryAfterSeconds);
  const body = await request.json().catch(() => null) as { token?: string } | null;
  const token = body?.token || "";
  if (!token) return json({ error: "Invalid or expired verification link" }, { status: 400 });
  const userId = await consumeAuthEmailToken(env.DB, token, "verify");
  if (!userId) return json({ error: "Invalid or expired verification link" }, { status: 400 });

  const now = new Date().toISOString();
  await env.DB.prepare("UPDATE users SET email_verified = 1, updated_at = ? WHERE id = ?")
    .bind(now, userId)
    .run();
  const user = await env.DB.prepare("SELECT id, email, display_name, avatar_url FROM users WHERE id = ? LIMIT 1")
    .bind(userId)
    .first();
  if (!user) return json({ error: "Invalid or expired verification link" }, { status: 400 });
  // Fix 3 (audit M-01): verifying is the account's first sign-in — any
  // earlier sessions for this user are revoked, like any other login.
  const session = await createRotatedSession(env.DB, String(user.id), request);
  return json(
    { user: { id: user.id, email: user.email, display_name: user.display_name || null, avatar_url: user.avatar_url || null, has_password: true } },
    { headers: { "set-cookie": sessionCookieHeader(session.sessionToken, session.maxAge) } },
  );
}

// Fix 1: send a fresh verification link to an unverified email account.
// The response is always the same generic text — it never says whether
// the address has an account, or whether it was already verified.
async function handleResendVerification(request: Request, env: Env) {
  if (!env.DB) return json({ error: "D1 binding not configured" }, { status: 503 });
  const body = await request.json().catch(() => null) as { email?: string } | null;
  const email = body?.email?.trim().toLowerCase() || "";
  if (!/^\S+@\S+\.\S+$/.test(email)) return json({ error: "Enter a valid email address" }, { status: 400 });
  const resendIp = await checkAuthRateLimit(env.DB, authIpKey("resend", clientIp(request)), AUTH_RATE_LIMITS.resendIp);
  if (!resendIp.allowed) return authRateLimited(resendIp.retryAfterSeconds);
  const resendEmail = await checkAuthRateLimit(env.DB, await authEmailKey("resend", email), AUTH_RATE_LIMITS.resendEmail);
  if (!resendEmail.allowed) return authRateLimited(resendEmail.retryAfterSeconds);

  const generic = { ok: true, message: "If an account exists for that email and it is not verified yet, a new verification link has been sent." };
  const user = await env.DB.prepare("SELECT id, email, email_verified FROM users WHERE lower(email) = lower(?) LIMIT 1")
    .bind(email)
    .first();
  if (user && !user.email_verified) {
    await sendVerificationEmail(env, new URL(request.url).origin, String(user.id), String(user.email));
  }
  return json(generic);
}

// Fix 1 (audit H-03): request a password reset. The response is always
// the same generic text — it never says whether the address has an
// account. A reset link is emailed only to accounts that actually have
// a password (Google-only accounts have none; the sign-in page already
// tells those users to continue with Google).
async function handleForgotPassword(request: Request, env: Env) {
  if (!env.DB) return json({ error: "D1 binding not configured" }, { status: 503 });
  const body = await request.json().catch(() => null) as { email?: string } | null;
  const email = body?.email?.trim().toLowerCase() || "";
  if (!/^\S+@\S+\.\S+$/.test(email)) return json({ error: "Enter a valid email address" }, { status: 400 });
  const forgotIp = await checkAuthRateLimit(env.DB, authIpKey("forgot", clientIp(request)), AUTH_RATE_LIMITS.forgotIp);
  if (!forgotIp.allowed) return authRateLimited(forgotIp.retryAfterSeconds);
  const forgotEmail = await checkAuthRateLimit(env.DB, await authEmailKey("forgot", email), AUTH_RATE_LIMITS.forgotEmail);
  if (!forgotEmail.allowed) return authRateLimited(forgotEmail.retryAfterSeconds);

  const generic = { ok: true, message: "If an account exists for that email, a password reset link has been sent." };
  const user = await env.DB.prepare("SELECT id, email, password_hash FROM users WHERE lower(email) = lower(?) LIMIT 1")
    .bind(email)
    .first();
  if (user && user.password_hash) {
    await sendResetEmail(env, new URL(request.url).origin, String(user.id), String(user.email));
  }
  return json(generic);
}

// Fix 1 (audit H-03): consume a reset token and set a new password.
// Same password rules as set-password (8–200 chars). A successful reset
// also marks the email verified — the reset link reached the owner's
// inbox, which proves ownership — and revokes ALL sessions, reusing the
// set-password revocation pattern. No session is issued: the user signs
// in fresh with the new password.
async function handleResetPassword(request: Request, env: Env) {
  if (!env.DB) return json({ error: "D1 binding not configured" }, { status: 503 });
  const body = await request.json().catch(() => null) as { token?: string; password?: string } | null;
  const token = body?.token || "";
  const password = body?.password || "";
  // Validate first so malformed 400s do not burn rate-limit quota
  // (same pattern as signup).
  if (password.length < 8 || password.length > 200) {
    return json({ error: "Password must be at least 8 characters" }, { status: 400 });
  }
  if (!token) return json({ error: "Invalid or expired reset link" }, { status: 400 });
  const resetIp = await checkAuthRateLimit(env.DB, authIpKey("reset", clientIp(request)), AUTH_RATE_LIMITS.resetIp);
  if (!resetIp.allowed) return authRateLimited(resetIp.retryAfterSeconds);
  const userId = await consumeAuthEmailToken(env.DB, token, "reset");
  if (!userId) return json({ error: "Invalid or expired reset link" }, { status: 400 });

  const now = new Date().toISOString();
  const passwordHash = await hashPassword(password);
  await env.DB.prepare("UPDATE users SET password_hash = ?, email_verified = 1, updated_at = ? WHERE id = ?")
    .bind(passwordHash, now, userId)
    .run();
  await env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(userId).run();
  return json({ ok: true, message: "Password reset. Please sign in with your new password." });
}

// Fix 3 (audit M-01): resolve the calling user from the session cookie.
// Returns null when there is no live session (same 401 as set-password).
async function requireSessionUser(request: Request, env: Env) {
  const token = cookies(request).get(SESSION_COOKIE);
  if (!token) return null;
  const user = await env.DB.prepare(
    `SELECT u.id, u.email, u.display_name, u.avatar_url
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND datetime(s.expires_at) > datetime('now')
     LIMIT 1`,
  )
    .bind(await sha256(token))
    .first();
  return user || null;
}

// Fix 3 (audit M-01): "sign out of all devices". Deletes every session
// for the user — including the one making this call — and clears the
// session cookie (both the __Host- name and the legacy bn_session name,
// in case an old cookie is still in the browser). The caller must sign
// in again afterwards. Same revocation pattern as set-password/reset.
async function handleLogoutAll(request: Request, env: Env) {
  if (!env.DB) return json({ error: "D1 binding not configured" }, { status: 503 });
  const user = await requireSessionUser(request, env);
  if (!user) return json({ error: "Sign in first" }, { status: 401 });
  await env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(user.id).run();
  return jsonWithSetCookies(
    { ok: true, message: "Signed out of all devices." },
    clearSessionCookieHeaders(),
  );
}

// Fix 3 (audit M-01): list the caller's own live sessions so they can see
// which devices are signed in. Never returns token values — only the
// session id, dates, stored user-agent and whether it is this session.
async function handleListSessions(request: Request, env: Env) {
  if (!env.DB) return json({ error: "D1 binding not configured" }, { status: 503 });
  const token = cookies(request).get(SESSION_COOKIE);
  if (!token) return json({ error: "Sign in first" }, { status: 401 });
  const user = await requireSessionUser(request, env);
  if (!user) return json({ error: "Sign in first" }, { status: 401 });
  const currentHash = await sha256(token);
  const result = await env.DB.prepare(
    `SELECT id, token_hash, created_at, expires_at, user_agent FROM sessions
     WHERE user_id = ? AND datetime(expires_at) > datetime('now')
     ORDER BY datetime(created_at) DESC`,
  )
    .bind(user.id)
    .all();
  const sessions = (
    result.results as { id: string; token_hash: string; created_at: string; expires_at: string; user_agent: string | null }[]
  ).map((row) => ({
    id: row.id,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    userAgent: row.user_agent || null,
    current: row.token_hash === currentHash,
  }));
  return json({ sessions });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const pathname = new URL(request.url).pathname;
    if (pathname === "/api/auth/google/start" && request.method === "GET") return handleGoogleStart(request, env);
    if (pathname === "/api/auth/google/callback" && request.method === "GET") return handleGoogleCallback(request, env);
    if (pathname === "/api/auth/signup" && request.method === "POST") return handleEmailSignup(request, env);
    if (pathname === "/api/auth/login" && request.method === "POST") return handleEmailLogin(request, env);
    if (pathname === "/api/auth/set-password" && request.method === "POST") return handleSetPassword(request, env);
    if (pathname === "/api/auth/verify-email" && request.method === "POST") return handleVerifyEmail(request, env);
    if (pathname === "/api/auth/resend-verification" && request.method === "POST") return handleResendVerification(request, env);
    if (pathname === "/api/auth/forgot-password" && request.method === "POST") return handleForgotPassword(request, env);
    if (pathname === "/api/auth/reset-password" && request.method === "POST") return handleResetPassword(request, env);
    if (pathname === "/api/auth/logout-all" && request.method === "POST") return handleLogoutAll(request, env);
    if (pathname === "/api/auth/sessions" && request.method === "GET") return handleListSessions(request, env);
    return baseWorker.fetch(request, env as any);
  },
};