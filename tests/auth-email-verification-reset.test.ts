import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  consumeAuthEmailToken,
  issueAuthEmailToken,
  sha256Hex,
} from "../worker/authTokens";
import {
  EMAIL_FROM_DEFAULT,
  resetEmailContent,
  sendTransactionalEmail,
  verificationEmailContent,
  type EmailBinding,
} from "../worker/email";
import { authEmailKey, authIpKey } from "../worker/authRateLimit";

// Runs the real migration SQL (0011) against real SQLite, then exercises
// the real token functions through a minimal D1-shaped shim. That way the
// tests check the actual SQL in worker/authTokens.ts — including the
// atomic DELETE ... RETURNING consume — not a JS re-implementation of it.

function createDb() {
  const sqlite = new DatabaseSync(":memory:");
  const migration = readFileSync(
    new URL("../cloudflare/migrations/0011_auth_email_tokens.sql", import.meta.url),
    "utf8",
  );
  sqlite.exec(migration);
  return {
    sqlite,
    prepare(sql: string) {
      return {
        bind(...params: unknown[]) {
          return {
            async first<T>() {
              const row = sqlite.prepare(sql).get(...(params as never[])) as T | undefined;
              return row ?? null;
            },
            async run() {
              sqlite.prepare(sql).run(...(params as never[]));
              return {};
            },
          };
        },
      };
    },
  };
}

describe("email verification + reset tokens (Fix 1)", () => {
  it("stores only the token hash, never the plaintext token", async () => {
    const db = createDb();
    const token = await issueAuthEmailToken(db as never, "user-1", "verify");
    const row = db.sqlite
      .prepare("SELECT token_hash FROM auth_email_tokens WHERE user_id = ?")
      .get("user-1") as { token_hash: string };
    expect(row.token_hash).toBe(await sha256Hex(token));
    expect(row.token_hash).not.toContain(token.slice(0, 8));
    expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM auth_email_tokens").get() as { n: number }).toEqual({ n: 1 });
  });

  it("consumes a valid token once, then it is gone", async () => {
    const db = createDb();
    const token = await issueAuthEmailToken(db as never, "user-1", "verify");
    expect(await consumeAuthEmailToken(db as never, token, "verify")).toBe("user-1");
    expect(await consumeAuthEmailToken(db as never, token, "verify")).toBeNull();
  });

  it("rejects an expired token", async () => {
    const db = createDb();
    const token = await issueAuthEmailToken(db as never, "user-1", "reset");
    db.sqlite
      .prepare("UPDATE auth_email_tokens SET expires_at = datetime('now', '-1 minute') WHERE user_id = ?")
      .run("user-1");
    expect(await consumeAuthEmailToken(db as never, token, "reset")).toBeNull();
  });

  it("rejects a token used for the wrong purpose", async () => {
    const db = createDb();
    const token = await issueAuthEmailToken(db as never, "user-1", "verify");
    expect(await consumeAuthEmailToken(db as never, token, "reset")).toBeNull();
    // The verify token is still usable after the failed reset attempt.
    expect(await consumeAuthEmailToken(db as never, token, "verify")).toBe("user-1");
  });

  it("re-issuing invalidates the previous token", async () => {
    const db = createDb();
    const first = await issueAuthEmailToken(db as never, "user-1", "verify");
    await issueAuthEmailToken(db as never, "user-1", "verify");
    expect(await consumeAuthEmailToken(db as never, first, "verify")).toBeNull();
  });

  it("keeps verify and reset tokens for one user independent", async () => {
    const db = createDb();
    const verify = await issueAuthEmailToken(db as never, "user-1", "verify");
    const reset = await issueAuthEmailToken(db as never, "user-1", "reset");
    expect(await consumeAuthEmailToken(db as never, verify, "verify")).toBe("user-1");
    expect(await consumeAuthEmailToken(db as never, reset, "reset")).toBe("user-1");
  });
});

describe("Cloudflare Email Sending mailer (Fix 1)", () => {
  it("sends via the EMAIL binding and returns its messageId", async () => {
    const sent: unknown[] = [];
    const binding: EmailBinding = {
      send: async (message) => {
        sent.push(message);
        return { messageId: "msg-123" };
      },
    };
    const result = await sendTransactionalEmail(
      { EMAIL: binding },
      { to: "user@example.com", subject: "Hi", html: "<p>Hi</p>", text: "Hi" },
    );
    expect(result).toEqual({ sent: true, messageId: "msg-123" });
    expect(sent).toHaveLength(1);
    const message = sent[0] as { from: string; to: string };
    expect(message.to).toBe("user@example.com");
    expect(message.from).toBe(EMAIL_FROM_DEFAULT);
  });

  it("respects an EMAIL_FROM override", async () => {
    let capturedFrom = "";
    const capturing: EmailBinding = {
      send: async (message) => {
        capturedFrom = message.from;
        return { messageId: "m" };
      },
    };
    await sendTransactionalEmail(
      { EMAIL: capturing, EMAIL_FROM: "Booknomics <hello@booknomics.com>" },
      { to: "user@example.com", subject: "Hi", html: "<p>Hi</p>", text: "Hi" },
    );
    expect(capturedFrom).toBe("Booknomics <hello@booknomics.com>");
  });

  it("reports sent:false when the EMAIL binding is not configured, without throwing", async () => {
    const result = await sendTransactionalEmail(
      {},
      { to: "user@example.com", subject: "Hi", html: "<p>Hi</p>", text: "Hi" },
    );
    expect(result.sent).toBe(false);
    expect(result.reason).toBe("email-binding-not-configured");
  });

  it("reports sent:false when the binding throws, without throwing", async () => {
    const failing: EmailBinding = {
      send: async () => {
        const error = new Error("sender domain not onboarded") as Error & { code: string };
        error.code = "E_SENDER_DOMAIN_NOT_AVAILABLE";
        throw error;
      },
    };
    const result = await sendTransactionalEmail(
      { EMAIL: failing },
      { to: "user@example.com", subject: "Hi", html: "<p>Hi</p>", text: "Hi" },
    );
    expect(result).toEqual({ sent: false, reason: "email-send-failed" });
  });

  it("builds verification and reset links carrying the token", () => {
    const verify = verificationEmailContent("https://www.booknomics.com", "tok-abc");
    expect(verify.subject).toContain("Verify");
    expect(verify.html).toContain("/auth?verify_token=tok-abc");
    expect(verify.text).toContain("/auth?verify_token=tok-abc");
    const reset = resetEmailContent("https://www.booknomics.com", "tok-xyz");
    expect(reset.subject).toContain("Reset");
    expect(reset.html).toContain("/auth?reset_token=tok-xyz");
    expect(reset.text).toContain("/auth?reset_token=tok-xyz");
  });
});

describe("rate-limit scopes for the new endpoints (Fix 1)", () => {
  it("uses distinct IP buckets per endpoint", () => {
    const ip = "203.0.113.7";
    const keys = new Set([
      authIpKey("verify", ip),
      authIpKey("forgot", ip),
      authIpKey("reset", ip),
      authIpKey("resend", ip),
      authIpKey("login", ip),
    ]);
    expect(keys.size).toBe(5);
  });

  it("uses distinct, hashed email buckets for forgot and resend", async () => {
    const forgot = await authEmailKey("forgot", "Victim@Example.com");
    const resend = await authEmailKey("resend", "victim@example.com");
    expect(forgot).not.toBe(resend);
    expect(forgot).not.toContain("victim");
    expect(forgot.startsWith("auth:forgot:email:")).toBe(true);
  });
});
