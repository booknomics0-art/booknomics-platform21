import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { CalendarClock, Check, CreditCard } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { apiFetch } from "@/lib/cloudflareApi";
import { useAuth } from "@/hooks/useAuth";
import { FEATURES } from "@/lib/plans";
import { isPersonalSupabaseEnabled, personalSupabase } from "@/lib/personalSupabase";

type Subscription = {
  id: string;
  plan: string;
  amount: number;
  status: string;
  expires_at: string | null;
  created_at: string;
  razorpay_subscription_id: string | null;
  cancel_at_cycle_end: boolean | null;
  provider_status: string | null;
};

type PlanKey = "weekly" | "monthly" | "quarterly";

const display = (date?: string | null) =>
  date ? new Date(date).toLocaleDateString("en-IN", { day: "numeric", month: "long", year: "numeric" }) : "Awaiting confirmation";

/**
 * Shows the signed-in user's membership on the Dashboard, using the same
 * subscription source as the My Subscription page (GET
 * /api/payments/razorpay/subscription, or the Supabase subscriptions table
 * in personal mode). Read-only: no billing, checkout or cancellation logic.
 */
export function MySubscriptionCard() {
  const { user } = useAuth();
  const [rows, setRows] = useState<Subscription[]>([]);
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");

  useEffect(() => {
    if (!user) {
      setRows([]);
      setState("ready");
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        if (isPersonalSupabaseEnabled) {
          if (!personalSupabase) throw new Error("Supabase authentication is not configured");
          const { data, error } = await personalSupabase.from("subscriptions")
            .select("id,plan,amount,status,expires_at,created_at,razorpay_subscription_id,cancel_at_cycle_end,provider_status")
            .eq("user_id", user.id).order("created_at", { ascending: false }).limit(20);
          if (error) throw error;
          if (!cancelled) {
            setRows(data || []);
            setState("ready");
          }
          return;
        }
        const data = await apiFetch<{ subscriptions: Subscription[] }>("/api/payments/razorpay/subscription");
        if (!cancelled) {
          setRows(data.subscriptions || []);
          setState("ready");
        }
      } catch {
        if (!cancelled) setState("error");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [user]);

  if (state === "loading") {
    return (
      <Card>
        <CardContent className="p-6">
          <h2 className="font-serif text-2xl font-bold mb-2">My Subscription</h2>
          <p className="text-sm text-muted-foreground">Loading membership…</p>
        </CardContent>
      </Card>
    );
  }
  if (state === "error") return null;

  const current = rows.find((r) => r.status === "active" && r.expires_at && new Date(r.expires_at) > new Date()) || rows[0];
  const active = !!current && current.status === "active" && !!current.expires_at && new Date(current.expires_at) > new Date();
  const planKey: PlanKey = current?.plan === "weekly" || current?.plan === "monthly" || current?.plan === "quarterly" ? current.plan : "monthly";
  const features = FEATURES.filter((feature) => feature[planKey]);

  return (
    <Card>
      <CardContent className="p-6">
        <div className="flex items-center gap-2 mb-4">
          <CreditCard className="h-5 w-5 text-primary" />
          <h2 className="font-serif text-2xl font-bold">My Subscription</h2>
        </div>
        {!current ? (
          <div className="space-y-4">
            <p className="text-sm text-muted-foreground">You have no active subscription. Premium unlocks ad-free reading, in-depth summaries, habit trackers and audio summaries.</p>
            <Button asChild className="w-full rounded-full"><Link to="/pricing">Explore Premium plans</Link></Button>
            <p className="text-center text-sm"><Link to="/account/subscription" className="text-primary underline">View details</Link></p>
          </div>
        ) : active ? (
          <div className="space-y-4">
            <div className="flex flex-wrap justify-between items-center gap-3">
              <div>
                <div className="text-xs text-muted-foreground uppercase tracking-wider">Current plan</div>
                <div className="font-serif text-xl font-bold capitalize mt-1">{current.plan} Premium</div>
              </div>
              <span className="rounded-full border border-primary/30 bg-primary/5 px-3 py-1 text-xs font-bold">Active</span>
            </div>
            <div className="grid grid-cols-2 gap-4 py-4 border-y text-sm">
              <div>
                <p className="text-xs text-muted-foreground">Amount</p>
                <p className="font-bold mt-1">₹{(current.amount / 100).toFixed(2)}</p>
              </div>
              <div>
                <p className="text-xs text-muted-foreground">{current.cancel_at_cycle_end ? "Access ends" : "Paid period ends"}</p>
                <p className="font-bold mt-1">{display(current.expires_at)}</p>
              </div>
            </div>
            <div>
              <p className="text-xs text-muted-foreground uppercase tracking-wider mb-3">What your plan includes</p>
              <ul className="space-y-2">
                {features.map((feature) => (
                  <li key={feature.label} className="flex items-start gap-2 text-sm">
                    <span className="mt-0.5 grid h-5 w-5 shrink-0 place-items-center rounded-full bg-emerald-500/10 text-emerald-700 dark:text-emerald-400">
                      <Check className="h-3.5 w-3.5" />
                    </span>
                    <span>{feature.label}</span>
                  </li>
                ))}
              </ul>
            </div>
            <p className="flex gap-2 items-center text-sm text-muted-foreground">
              <CalendarClock className="w-4 h-4 text-primary shrink-0" />
              {current.cancel_at_cycle_end ? "Auto-renewal is scheduled to stop." : "Renews automatically unless you cancel."}
            </p>
            <Button asChild variant="outline" className="w-full rounded-full"><Link to="/account/subscription">Manage subscription</Link></Button>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="flex flex-wrap justify-between items-center gap-3">
              <div>
                <div className="text-xs text-muted-foreground uppercase tracking-wider">Current plan</div>
                <div className="font-serif text-xl font-bold capitalize mt-1">{current.plan} Premium</div>
              </div>
              <span className="rounded-full border border-amber-300/50 bg-amber-100/50 px-3 py-1 text-xs font-bold capitalize">{current.status}</span>
            </div>
            <p className="text-sm text-muted-foreground">
              {current.status === "pending"
                ? "Razorpay is processing your mandate/payment. If you paid, check your payment status with support before cancelling or paying again."
                : "This membership is not currently active."}
            </p>
            <Button asChild className="w-full rounded-full"><Link to="/account/subscription">Manage subscription</Link></Button>
            <p className="text-center text-sm"><Link to="/pricing" className="text-primary underline">Explore Premium plans</Link></p>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
