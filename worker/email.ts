// Transactional email via Cloudflare Email Sending (security Fix 1,
// 2026-12-21). Mailer decision changed 2026-12-21: Resend was dropped —
// the account already has Workers Paid ($5/mo) active, and on Workers Paid
// Email Sending delivers to ANY recipient (3,000 emails/month included,
// then $0.35/1,000). No separate provider, no API key in the Worker.
//
// How it works (verified against the Cloudflare docs,
// developers.cloudflare.com/email-service/api/send-emails/workers-api):
//   - wrangler.jsonc declares `"send_email": [{ "name": "EMAIL" }]`
//     (this PR adds it — the binding does NOT exist in wrangler.jsonc yet).
//   - Code calls `env.EMAIL.send({ to, from, subject, html, text })` and
//     gets back `{ messageId }`. Errors are thrown as Error objects with
//     a `.code` property (e.g. E_SENDER_DOMAIN_NOT_AVAILABLE).
//   - `from` must be on a domain onboarded as a sending domain in
//     Email Service (SPF/DKIM records). Until booknomics.com is onboarded,
//     sends fail with E_SENDER_DOMAIN_NOT_AVAILABLE and this module
//     reports `sent: false` — it never throws into the auth handler, so a
//     mail outage can never 500 a signup/login. The user can still verify
//     later via POST /api/auth/resend-verification once onboarding is done.
//   - Email Sending is still beta, and new accounts get a conservative
//     daily quota that grows over time; transactional mail only.
//
// The sender address is the plain-text wrangler var EMAIL_FROM
// (default below) — change it in wrangler.jsonc, never hardcode a
// different address in code. It must be on the onboarded sending domain.

export type EmailBinding = {
  send: (message: {
    to: string;
    from: string;
    subject: string;
    html?: string;
    text?: string;
  }) => Promise<{ messageId: string }>;
};

export type MailerEnv = {
  EMAIL?: EmailBinding;
  EMAIL_FROM?: string;
};

export const EMAIL_FROM_DEFAULT = "Booknomics <noreply@booknomics.com>";

export type SendResult = { sent: boolean; messageId?: string; reason?: string };

/**
 * Send one transactional email. Never throws: a missing binding or a
 * failed send returns `{ sent: false, reason }` and logs the error code,
 * so callers can tell the user the email could not be sent without
 * leaking provider internals.
 */
export async function sendTransactionalEmail(
  env: MailerEnv,
  message: { to: string; subject: string; html: string; text: string },
): Promise<SendResult> {
  if (!env.EMAIL) {
    console.error("email sending failed: EMAIL binding not configured");
    return { sent: false, reason: "email-binding-not-configured" };
  }
  try {
    const result = await env.EMAIL.send({
      to: message.to,
      from: env.EMAIL_FROM || EMAIL_FROM_DEFAULT,
      subject: message.subject,
      html: message.html,
      text: message.text,
    });
    return { sent: true, messageId: result.messageId };
  } catch (error) {
    const code = error instanceof Error && "code" in error ? String((error as { code: unknown }).code) : "unknown";
    console.error(`email sending failed: ${code} ${error instanceof Error ? error.message : String(error)}`);
    return { sent: false, reason: "email-send-failed" };
  }
}

const escapeHtml = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function verificationEmailContent(origin: string, token: string) {
  const link = `${origin}/auth?verify_token=${encodeURIComponent(token)}`;
  return {
    subject: "Verify your Booknomics email",
    html: `<p>Welcome to Booknomics! Please verify your email address by clicking the link below. The link works once and expires in 30 minutes.</p><p><a href="${escapeHtml(link)}">Verify my email</a></p><p>If you did not create a Booknomics account, you can ignore this email.</p>`,
    text: `Welcome to Booknomics! Verify your email address by opening this link (works once, expires in 30 minutes): ${link}\n\nIf you did not create a Booknomics account, you can ignore this email.`,
  };
}

export function resetEmailContent(origin: string, token: string) {
  const link = `${origin}/auth?reset_token=${encodeURIComponent(token)}`;
  return {
    subject: "Reset your Booknomics password",
    html: `<p>We received a request to reset your Booknomics password. Click the link below to choose a new password. The link works once and expires in 30 minutes.</p><p><a href="${escapeHtml(link)}">Reset my password</a></p><p>If you did not request this, you can ignore this email — your password will not change.</p>`,
    text: `We received a request to reset your Booknomics password. Open this link to choose a new password (works once, expires in 30 minutes): ${link}\n\nIf you did not request this, you can ignore this email — your password will not change.`,
  };
}
