-- Session device info (security Fix 3, audit M-01).
-- GET /api/auth/sessions lists a user's own sessions so they can see which
-- devices are signed in; without a stored user-agent the list could only
-- show dates. Nullable, no backfill needed — old sessions simply show
-- "Unknown device". Run this migration on production D1 BEFORE deploying
-- Fix 3: createRotatedSession() inserts user_agent, and the INSERT fails
-- (login 500s) if the column does not exist yet.
ALTER TABLE sessions ADD COLUMN user_agent TEXT;
