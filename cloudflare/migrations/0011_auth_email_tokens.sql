-- Email verification + password-reset tokens (security Fix 1).
-- One table for both purposes ('verify' for new email signups, 'reset'
-- for forgot password). Only the SHA-256 hash of a token is stored — the
-- plaintext token exists only in the email link sent to the account owner.
-- Tokens are consumed with an atomic DELETE ... RETURNING (see
-- worker/authTokens.ts), so a token is single-use by construction and an
-- expired token can never be consumed. No email address is stored here:
-- the owner is looked up from users via user_id, so no extra PII.
CREATE TABLE IF NOT EXISTS auth_email_tokens (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('verify', 'reset')),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_auth_email_tokens_user_purpose
  ON auth_email_tokens (user_id, purpose);
CREATE INDEX IF NOT EXISTS idx_auth_email_tokens_expires_at
  ON auth_email_tokens (expires_at);
