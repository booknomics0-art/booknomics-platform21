import { useState, type FormEvent } from "react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { KeyRound } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/cloudflareApi";

type Props = {
  email: string;
  hasPassword?: boolean;
  onPasswordSet?: () => void;
};

/**
 * Lets a signed-in user set (or change) their Booknomics password.
 * Google-created accounts start with no password at all, so email/password
 * sign-in cannot work for them until one is set here.
 */
export function SetPasswordCard({ email, hasPassword, onPasswordSet }: Props) {
  const [currentPassword, setCurrentPassword] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [done, setDone] = useState(false);

  const changing = hasPassword === true || done;

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (password.length < 8) {
      toast.error("Password must be at least 8 characters");
      return;
    }
    if (password !== confirmPassword) {
      toast.error("Passwords do not match");
      return;
    }
    setLoading(true);
    try {
      await apiFetch<{ ok: boolean }>("/api/auth/set-password", {
        method: "POST",
        body: JSON.stringify({
          password,
          ...(changing ? { currentPassword } : {}),
        }),
      });
      setCurrentPassword("");
      setPassword("");
      setConfirmPassword("");
      setDone(true);
      toast.success(
        changing
          ? "Password changed. Other devices have been signed out."
          : "Password set. You can now sign in with your email and this password.",
      );
      onPasswordSet?.();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not set your password");
    } finally {
      setLoading(false);
    }
  };

  return (
    <Card>
      <CardContent className="p-6">
        <div className="flex items-center gap-2 mb-2">
          <KeyRound className="h-5 w-5 text-gold" />
          <h2 className="font-serif text-2xl font-bold">
            {changing ? "Change your password" : "Set a password"}
          </h2>
        </div>
        <p className="text-sm text-muted-foreground mb-5">
          {changing
            ? `Change the Booknomics password for ${email}.`
            : `Your account signs in with Google, so it has no Booknomics password yet. Set one here and you can also sign in with ${email} and this password.`}
        </p>
        <form onSubmit={handleSubmit} className="space-y-4">
          {changing && (
            <div>
              <Label htmlFor="current-password">Current password</Label>
              <Input
                id="current-password"
                type="password"
                autoComplete="current-password"
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
                required
                className="mt-1.5"
              />
            </div>
          )}
          <div>
            <Label htmlFor="new-password">{changing ? "New password" : "Password"}</Label>
            <Input
              id="new-password"
              type="password"
              autoComplete="new-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              minLength={8}
              className="mt-1.5"
            />
          </div>
          <div>
            <Label htmlFor="confirm-password">Confirm password</Label>
            <Input
              id="confirm-password"
              type="password"
              autoComplete="new-password"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              required
              minLength={8}
              className="mt-1.5"
            />
          </div>
          <Button
            type="submit"
            disabled={loading}
            className="w-full bg-gold text-primary-foreground hover:opacity-90 rounded-full"
          >
            {loading ? "Please wait…" : changing ? "Change password" : "Set password"}
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}
