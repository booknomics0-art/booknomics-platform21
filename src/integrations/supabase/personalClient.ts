import { createClient } from '@supabase/supabase-js';

// The SDK client for the separate personal-auth backend lives here, under
// src/integrations/supabase/, the one path the browser Supabase guard
// (scripts/guard-no-browser-supabase.mjs) explicitly exempts — the same
// pattern as src/integrations/supabase/client.ts. Nothing else under src/
// may import the SDK directly. The client is only created when the personal
// auth backend is selected; otherwise it is null and the Cloudflare session
// (__Host-bn_session cookie) is the only auth path.
const authUrl = (import.meta.env.VITE_AUTH_SUPABASE_URL || '').trim();
const authKey = (import.meta.env.VITE_AUTH_SUPABASE_PUBLISHABLE_KEY || '').trim();
const personalAuthEnabled =
  (import.meta.env.VITE_AUTH_BACKEND || 'cloudflare').trim().toLowerCase() === 'supabase';

export const personalSupabaseClient =
  personalAuthEnabled && authUrl && authKey
    ? createClient(authUrl, authKey, {
        auth: {
          autoRefreshToken: true,
          persistSession: true,
          detectSessionInUrl: true,
          flowType: 'pkce',
          storageKey: 'booknomics-new-supabase-auth',
        },
      })
    : null;