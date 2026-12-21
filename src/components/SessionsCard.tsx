import { useEffect, useState } from "react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { MonitorSmartphone } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/cloudflareApi";
import { useAuth } from "@/hooks/useAuth";

type SessionRow = {
  id: string;
  createdAt: string;
  expiresAt: string;
  userAgent: string | null;
  current: boolean;
};

/**
 * Fix 3 (audit M-01): shows the user's own signed-in sessions (from
 * GET /api/auth/sessions) and offers "Sign out of all devices"
 * (POST /api/auth/logout-all). Cloudflare path only — the Dashboard
 * hides this card when the Supabase personal-auth backend is enabled.
 * A session's device is shown from its stored user-agent; sessions
 * created before Fix 3 have none and show as "Unknown device".
 */
export function SessionsCard() {
  const { signOutEverywhere } = useAuth();
  const [sessions, setSessions] = useState<SessionRow[] | null>(null);
  const [signingOut, setSigningOut] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const data = await apiFetch<{ sessions: SessionRow[] }>("/api/auth/sessions");
        if (!cancelled) setSessions(data.sessions ?? []);
      } catch {
        if (!cancelled) setSessions([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const handleSignOutEverywhere = async () => {
    setSigningOut(true);
    try {
      await signOutEverywhere();
      toast.success("Signed out of all devices. Please sign in again.");
      window.location.href = "/auth";
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not sign out everywhere");
      setSigningOut(false);
    }
  };

  const deviceLabel = (userAgent: string | null) => {
    if (!userAgent) return "Unknown device";
    if (/Mobile|Android|iPhone|iPad/i.test(userAgent)) return "Mobile device";
    if (/Windows/i.test(userAgent)) return "Windows device";
    if (/Macintosh|Mac OS/i.test(userAgent)) return "Mac device";
    if (/Linux/i.test(userAgent)) return "Linux device";
    return "Device";
  };

  const dateLabel = (iso: string) => {
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
  };

  return (
    <Card>
      <CardContent className="p-6">
        <div className="flex items-center gap-2 mb-2">
          <MonitorSmartphone className="h-5 w-5 text-gold" />
          <h2 className="font-serif text-2xl font-bold">Signed-in devices</h2>
        </div>
        <p className="text-sm text-muted-foreground mb-5">
          Every sign-in signs you out on your other devices. If you do not recognise a device below, sign out
          everywhere and change your password.
        </p>
        {sessions === null ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : sessions.length === 0 ? (
          <p className="text-sm text-muted-foreground">No active sessions found.</p>
        ) : (
          <ul className="space-y-3 mb-5">
            {sessions.map((session) => (
              <li key={session.id} className="flex items-start justify-between gap-3 text-sm">
                <div className="min-w-0">
                  <div className="font-medium truncate">{deviceLabel(session.userAgent)}</div>
                  <div className="text-xs text-muted-foreground">
                    Signed in {dateLabel(session.createdAt)} · expires {dateLabel(session.expiresAt)}
                  </div>
                  {session.userAgent && (
                    <div className="text-xs text-muted-foreground truncate">{session.userAgent}</div>
                  )}
                </div>
                {session.current && (
                  <span className="shrink-0 text-xs font-semibold text-primary">This device</span>
                )}
              </li>
            ))}
          </ul>
        )}
        <Button
          variant="outline"
          className="w-full rounded-full"
          onClick={handleSignOutEverywhere}
          disabled={signingOut}
        >
          {signingOut ? "Signing out…" : "Sign out of all devices"}
        </Button>
      </CardContent>
    </Card>
  );
}
