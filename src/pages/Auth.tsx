import { useEffect, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { Layout } from "@/components/Layout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { safeRedirectPath } from "@/lib/safeRedirect";
import { toast } from "sonner";
import { trackLogin, trackSignup } from "@/lib/analytics";
import { SEO } from "@/components/SEO";
import { apiFetch, apiRawFetch, googleSignInUrl, type CloudflareUser } from "@/lib/cloudflareApi";
import { recordReferralIfPending } from "@/lib/referrals";
import { isPersonalSupabaseEnabled, personalSupabase } from '@/lib/personalSupabase';

const Auth = () => {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const [mode, setMode] = useState<"signin" | "signup">("signin");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [loading, setLoading] = useState(false);
  const [previewBackendMissing, setPreviewBackendMissing] = useState(false);
  // Fix 1: email verification + password reset (Cloudflare auth only).
  const [forgotMode, setForgotMode] = useState(false);
  const [resetToken, setResetToken] = useState<string | null>(null);
  const [resetPassword, setResetPassword] = useState("");
  const [resetConfirm, setResetConfirm] = useState("");
  const [needsVerificationEmail, setNeedsVerificationEmail] = useState<string | null>(null);

  const rawNext = params.get("next") ?? "";
  const next = safeRedirectPath(rawNext);
  const afterAuth = next || "/";

  useEffect(() => {
    document.title = "Sign in — Booknomics";
    let cancelled = false;

    (async () => {
      try {
        if (isPersonalSupabaseEnabled) {
          if (!personalSupabase) {
            if (!cancelled) toast.error('New Supabase authentication is not configured');
            return;
          }
          const { data, error } = await personalSupabase.auth.getSession();
          if (error) throw error;
          if (!cancelled && data.session) {
            await recordReferralIfPending();
            if (!cancelled) navigate(afterAuth, { replace: true });
          }
          return;
        }
        const response = await apiRawFetch("/api/auth/session");
        if (response.status === 404 && window.location.hostname.endsWith(".vercel.app")) {
          if (!cancelled) setPreviewBackendMissing(true);
          return;
        }
        if (!response.ok) return;
        const data = await response.json() as { user: Omit<CloudflareUser, "user_metadata"> | null };
        if (!cancelled && data.user) {
          await recordReferralIfPending();
          navigate(afterAuth, { replace: true });
        }
      } catch {
        // Signed-out state is valid on the auth page.
      }
    })();

    if (isPersonalSupabaseEnabled && personalSupabase) {
      const { data } = personalSupabase.auth.onAuthStateChange((event, session) => {
        if (!cancelled && event === 'SIGNED_IN' && session) {
          // Run follow-up RPC outside the auth state callback to avoid
          // re-entrant Supabase client calls during session initialization.
          setTimeout(() => {
            void recordReferralIfPending().finally(() => {
              if (!cancelled) navigate(afterAuth, { replace: true });
            });
          }, 0);
        }
      });
      return () => { cancelled = true; data.subscription.unsubscribe(); };
    }

    return () => {
      cancelled = true;
    };
  }, [afterAuth, navigate]);

  // Fix 1: handle the links emailed by the Worker. ?verify_token= posts
  // to /api/auth/verify-email (the Worker sets the session cookie on
  // success); ?reset_token= opens the reset-password form below.
  // Supabase auth is untouched — this runs only on the Cloudflare path.
  useEffect(() => {
    if (isPersonalSupabaseEnabled) return;
    const verifyToken = params.get("verify_token");
    const reset = params.get("reset_token");
    if (reset) {
      setResetToken(reset);
      return;
    }
    if (!verifyToken) return;
    (async () => {
      try {
        const response = await apiRawFetch("/api/auth/verify-email", {
          method: "POST",
          body: JSON.stringify({ token: verifyToken }),
        });
        if (!response.ok) throw new Error("Verification link is invalid or expired.");
        toast.success("Email verified — welcome!");
        navigate(afterAuth, { replace: true });
      } catch {
        toast.error("Verification link is invalid or expired. Use 'Resend verification email' below to get a new one.");
      }
    })();
    // Runs once on mount for the token in the URL; params/afterAuth are
    // stable for the lifetime of this page load.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleEmail = async (e: React.FormEvent) => {
    e.preventDefault();
    if (previewBackendMissing && !isPersonalSupabaseEnabled) return;
    setLoading(true);
    try {
      if (isPersonalSupabaseEnabled) {
        if (!personalSupabase) throw new Error('New Supabase authentication is not configured');
        if (mode === 'signup') {
          const { data, error } = await personalSupabase.auth.signUp({
            email,
            password,
            options: {
              data: { full_name: name.trim() },
              emailRedirectTo: `${window.location.origin}/auth?next=${encodeURIComponent(afterAuth)}`,
            },
          });
          if (error) throw error;
          trackSignup('email');
          if (!data.session) {
            toast.success('Check your inbox to confirm your email, then sign in.');
            return;
          }
          await recordReferralIfPending();
          navigate(afterAuth, { replace: true });
        } else {
          const { error } = await personalSupabase.auth.signInWithPassword({ email, password });
          if (error) throw error;
          trackLogin('email');
          toast.success('Welcome back');
          await recordReferralIfPending();
          navigate(afterAuth, { replace: true });
        }
        return;
      }
      if (mode === "signup") {
        // Fix 1: signup no longer returns a session — the account is
        // unverified until the emailed link is clicked. Do not navigate:
        // the session check would bounce the user straight back here.
        const result = await apiFetch<{ user: Omit<CloudflareUser, "user_metadata">; emailVerified?: boolean; message?: string }>("/api/auth/signup", {
          method: "POST",
          body: JSON.stringify({ email, password, name }),
        });
        trackSignup("email");
        if (result.emailVerified === false) {
          toast.success(result.message || "Check your inbox to verify your email, then sign in.");
          setMode("signin");
          return;
        }
        toast.success("Account created successfully");
      } else {
        await apiFetch<{ user: Omit<CloudflareUser, "user_metadata"> }>("/api/auth/login", {
          method: "POST",
          body: JSON.stringify({ email, password }),
        });
        trackLogin("email");
        toast.success("Welcome back");
      }
      await recordReferralIfPending();
      navigate(afterAuth, { replace: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Authentication failed";
      // Fix 1: the Worker returns 403 "Please verify your email address
      // before signing in." for unverified accounts — offer the resend
      // link instead of leaving the user stuck.
      if (message.toLowerCase().includes("verify your email")) setNeedsVerificationEmail(email);
      toast.error(message);
    } finally {
      setLoading(false);
    }
  };

  const handleForgotPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    try {
      await apiFetch("/api/auth/forgot-password", {
        method: "POST",
        body: JSON.stringify({ email }),
      });
      toast.success("If an account exists for that email, a password reset link has been sent.");
      setForgotMode(false);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not send the reset link");
    } finally {
      setLoading(false);
    }
  };

  const handleResetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!resetToken) return;
    if (resetPassword.length < 8) {
      toast.error("Password must be at least 8 characters");
      return;
    }
    if (resetPassword !== resetConfirm) {
      toast.error("Passwords do not match");
      return;
    }
    setLoading(true);
    try {
      await apiFetch("/api/auth/reset-password", {
        method: "POST",
        body: JSON.stringify({ token: resetToken, password: resetPassword }),
      });
      toast.success("Password reset. Please sign in with your new password.");
      setResetToken(null);
      setResetPassword("");
      setResetConfirm("");
      setMode("signin");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Reset link is invalid or expired");
    } finally {
      setLoading(false);
    }
  };

  const handleResendVerification = async () => {
    if (!needsVerificationEmail) return;
    setLoading(true);
    try {
      await apiFetch("/api/auth/resend-verification", {
        method: "POST",
        body: JSON.stringify({ email: needsVerificationEmail }),
      });
      toast.success("If an account exists for that email and it is not verified yet, a new verification link has been sent.");
      setNeedsVerificationEmail(null);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not resend the verification email");
    } finally {
      setLoading(false);
    }
  };

  const handleGoogle = async () => {
    if (previewBackendMissing && !isPersonalSupabaseEnabled) return;
    setLoading(true);
    try {
      if (isPersonalSupabaseEnabled) {
        if (!personalSupabase) throw new Error('New Supabase authentication is not configured');
        const { data, error } = await personalSupabase.auth.signInWithOAuth({
          provider: 'google',
          options: {
            redirectTo: `${window.location.origin}/auth?next=${encodeURIComponent(afterAuth)}`,
            skipBrowserRedirect: true,
          },
        });
        if (error) throw error;
        if (!data.url) throw new Error('Google sign-in URL is unavailable');
        trackLogin('google');
        window.location.assign(data.url);
        return;
      }
      // Static Vercel previews do not host the Cloudflare Worker auth routes.
      // Check availability before navigating away to a dead OAuth URL.
      const response = await apiRawFetch("/api/auth/session");
      if (response.status === 404 && window.location.hostname.endsWith(".vercel.app")) {
        setPreviewBackendMissing(true);
        toast.error("This preview has no authentication backend. Use an isolated Cloudflare staging deployment to test sign-in.");
        return;
      }
      if (!response.ok) throw new Error("Authentication service is unavailable");
      trackLogin("google");
      const authReturn = `/auth?next=${encodeURIComponent(afterAuth)}`;
      window.location.href = googleSignInUrl(authReturn);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not reach the authentication service.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <Layout>
      <SEO
        title="Sign In — Booknomics"
        description="Sign in to Booknomics."
        canonical="https://booknomics.com/auth"
        noindex
      />
      <div className="container max-w-md py-16">
        <div className="text-center mb-8">
          <img src="/booknomics-icon-512.png" alt="Booknomics" width={56} height={56} className="h-14 w-14 rounded-2xl mx-auto mb-4 shadow-cover" />
          <h1 className="font-serif text-4xl font-bold tracking-tight">{mode === "signin" ? "Welcome back" : "Begin reading"}</h1>
          <p className="text-muted-foreground mt-2">{mode === "signin" ? "Sign in to your library" : "Create your free account"}</p>
        </div>

        <div className="bg-card border border-border rounded-2xl p-8 shadow-paper">
          {previewBackendMissing && !isPersonalSupabaseEnabled && (
            <p role="alert" className="mb-5 rounded-lg border border-amber-300/50 bg-amber-100/50 p-3 text-sm text-foreground">
              This Vercel preview shows the interface only. Sign-in and account data need the Cloudflare Worker backend, which is not deployed on this preview. No account changes were made.
            </p>
          )}
          <Button disabled={loading || (previewBackendMissing && !isPersonalSupabaseEnabled)} onClick={handleGoogle} variant="outline" className="w-full rounded-full gap-2" size="lg">
            <svg className="h-4 w-4" viewBox="0 0 24 24"><path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"/><path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"/><path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"/><path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"/></svg>
            Continue with Google
          </Button>
          <div className="my-6 flex items-center gap-3 text-xs text-muted-foreground"><div className="h-px flex-1 bg-border" />OR<div className="h-px flex-1 bg-border" /></div>

          {resetToken && (
            <form onSubmit={handleResetPassword} className="space-y-4">
              <p className="text-sm text-muted-foreground">Choose a new password for your account.</p>
              <div>
                <Label htmlFor="reset-password">New password</Label>
                <Input id="reset-password" type="password" autoComplete="new-password" value={resetPassword} onChange={e => setResetPassword(e.target.value)} required minLength={8} className="mt-1.5" />
              </div>
              <div>
                <Label htmlFor="reset-confirm">Confirm new password</Label>
                <Input id="reset-confirm" type="password" autoComplete="new-password" value={resetConfirm} onChange={e => setResetConfirm(e.target.value)} required minLength={8} className="mt-1.5" />
              </div>
              <Button type="submit" disabled={loading} className="w-full bg-gold text-primary-foreground hover:opacity-90 rounded-full" size="lg">
                {loading ? "Please wait…" : "Reset password"}
              </Button>
            </form>
          )}
          {forgotMode && !resetToken && (
            <form onSubmit={handleForgotPassword} className="space-y-4">
              <p className="text-sm text-muted-foreground">Enter your email and we will send a password reset link if an account exists for it.</p>
              <div>
                <Label htmlFor="forgot-email">Email</Label>
                <Input id="forgot-email" type="email" autoComplete="email" value={email} onChange={e => setEmail(e.target.value)} required className="mt-1.5" />
              </div>
              <Button type="submit" disabled={loading} className="w-full bg-gold text-primary-foreground hover:opacity-90 rounded-full" size="lg">
                {loading ? "Please wait…" : "Send reset link"}
              </Button>
              <p className="text-center text-sm text-muted-foreground">
                <button type="button" onClick={() => setForgotMode(false)} className="text-primary font-medium hover:underline">Back to sign in</button>
              </p>
            </form>
          )}
          {!resetToken && !forgotMode && (
          <form onSubmit={handleEmail} className="space-y-4">
            {mode === "signup" && (
              <div>
                <Label htmlFor="name">Name</Label>
                <Input id="name" autoComplete="name" value={name} onChange={e => setName(e.target.value)} required className="mt-1.5" />
              </div>
            )}
            <div>
              <Label htmlFor="email">Email</Label>
              <Input id="email" type="email" autoComplete="email" value={email} onChange={e => setEmail(e.target.value)} required className="mt-1.5" />
            </div>
            <div>
              <Label htmlFor="password">Password</Label>
              <Input id="password" type="password" autoComplete={mode === "signup" ? "new-password" : "current-password"} value={password} onChange={e => setPassword(e.target.value)} required minLength={8} className="mt-1.5" />
            </div>
            <Button type="submit" disabled={loading || (previewBackendMissing && !isPersonalSupabaseEnabled)} className="w-full bg-gold text-primary-foreground hover:opacity-90 rounded-full" size="lg">
              {loading ? "Please wait…" : mode === "signin" ? "Sign in" : "Create account"}
            </Button>
          </form>
          )}

          {mode === "signin" && !isPersonalSupabaseEnabled && !resetToken && !forgotMode && (
            <p className="text-center text-sm mt-4">
              <button onClick={() => setForgotMode(true)} className="text-primary font-medium hover:underline">Forgot password?</button>
            </p>
          )}
          {needsVerificationEmail && !resetToken && (
            <p className="text-center text-sm text-muted-foreground mt-4">
              Didn&apos;t get the verification email?{" "}
              <button onClick={handleResendVerification} disabled={loading} className="text-primary font-medium hover:underline">Resend verification email</button>
            </p>
          )}

          {mode === "signin" && !isPersonalSupabaseEnabled && (
            <p className="text-center text-sm text-muted-foreground mt-6">
              Signed up with Google and never set a password? Continue with Google
              above, then set a password from your Dashboard — after that, email
              and password sign-in will work too.
            </p>
          )}

          <p className="text-center text-sm text-muted-foreground mt-6">
            {mode === "signin" ? "New here?" : "Already have an account?"}{" "}
            <button onClick={() => setMode(mode === "signin" ? "signup" : "signin")} className="text-primary font-medium hover:underline">
              {mode === "signin" ? "Create one" : "Sign in"}
            </button>
          </p>
        </div>
      </div>
    </Layout>
  );
};

export default Auth;
