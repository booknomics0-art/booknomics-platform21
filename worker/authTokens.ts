// Email verification + password-reset tokens (security Fix 1, 2026-12-21;
// audit H-01 + H-03).
//
// One table (`auth_email_tokens`, migration 0011) serves both purposes:
// 'verify' (new email signup) and 'reset' (forgot password). Only the
// SHA-256 hash of a token is ever stored — the plaintext token exists only
// in the email link sent to the account owner.
//
// Consumption is a single atomic `DELETE ... RETURNING`, so a token is
// single-use by construction: two concurrent consumes cannot both succeed,
// and there is no check-then-insert race (audit M-06). Expiry is enforced
// in the same statement, so an expired token can never be consumed.

export type AuthEmailTokenPurpose = "verify" | "reset";

/** Tokens are valid for 30 minutes from issue. */
export const AUTH_EMAIL_TOKEN_TTL_MINUTES = 30;

/** Minimal shape of the Cloudflare D1 binding used here. */
export type D1PreparedStatement = {
  bind: (...args: (string | number)[]) => {
    first: <T>() => Promise<T | null>;
    run: () => Promise<unknown>;
  };
};
export type D1Database = { prepare: (query: string) => D1PreparedStatement };

const encoder = new TextEncoder();

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** 32 random bytes, base64url — the same token shape as the OAuth state. */
export function randomAuthToken(bytes = 32): string {
  const data = new Uint8Array(bytes);
  crypto.getRandomValues(data);
  let binary = "";
  for (const byte of data) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function expiryIso(): string {
  return new Date(Date.now() + AUTH_EMAIL_TOKEN_TTL_MINUTES * 60_000).toISOString();
}

/**
 * Issue a token for `userId` + `purpose`. Any older token for the same
 * user + purpose is deleted first, so only the latest emailed link works.
 * Returns the plaintext token — callers must send it only to the account
 * owner by email, never log it or return it in an API response.
 */
export async function issueAuthEmailToken(
  db: D1Database,
  userId: string,
  purpose: AuthEmailTokenPurpose,
): Promise<string> {
  const token = randomAuthToken();
  const tokenHash = await sha256Hex(token);
  const now = new Date().toISOString();
  await db
    .prepare("DELETE FROM auth_email_tokens WHERE user_id = ? AND purpose = ?")
    .bind(userId, purpose)
    .run();
  await db
    .prepare(
      `INSERT INTO auth_email_tokens (token_hash, user_id, purpose, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .bind(tokenHash, userId, purpose, expiryIso(), now)
    .run();
  return token;
}

/**
 * Atomically consume a token: deletes the row and returns the user id, but
 * only if the token hash matches, the purpose matches, and the token has
 * not expired. Returns null for an unknown, wrong-purpose, expired, or
 * already-used token — all four look identical to the caller, so no
 * information leaks about which one it was.
 */
export async function consumeAuthEmailToken(
  db: D1Database,
  token: string,
  purpose: AuthEmailTokenPurpose,
): Promise<string | null> {
  const tokenHash = await sha256Hex(token);
  const row = await db
    .prepare(
      `DELETE FROM auth_email_tokens
       WHERE token_hash = ? AND purpose = ? AND datetime(expires_at) > datetime('now')
       RETURNING user_id`,
    )
    .bind(tokenHash, purpose)
    .first<{ user_id: string }>();
  return row ? String(row.user_id) : null;
}
