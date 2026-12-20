-- Per-key fixed-window rate limits for the auth routes (security Fix 2).
-- Dedicated counter table: never write rate-limit accounting to
-- admin_access_logs (audit M-06: check-then-insert races, and quota rows
-- pollute the audit trail). Keys are opaque strings such as
-- "auth:login:ip:1.2.3.4" or "auth:login:email:<sha256>"; raw emails are
-- never stored here. A row's window resets in place when it expires, so
-- rows only accumulate one per distinct IP/email key; prune rows with
-- window_started_at older than a day if the table ever grows large.
CREATE TABLE IF NOT EXISTS auth_rate_limits (
  key TEXT PRIMARY KEY,
  window_started_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0)
);
CREATE INDEX IF NOT EXISTS idx_auth_rate_limits_window_started_at
  ON auth_rate_limits (window_started_at);
