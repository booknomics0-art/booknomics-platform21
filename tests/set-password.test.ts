import { describe, expect, it } from 'vitest';
import authWorker from '../worker/entry';

// Minimal in-memory stand-in for the D1 binding, covering only the queries
// the email signup/login and set-password handlers issue.
function makeDb() {
  const users = new Map<string, any>();
  const sessions = new Map<string, any>(); // token_hash -> row

  const sha256 = async (value: string) => {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  };

  const db = {
    users,
    sessions,
    async addGoogleUser(email: string) {
      const id = crypto.randomUUID();
      users.set(email, {
        id,
        email,
        password_hash: null,
        display_name: 'Google User',
        avatar_url: null,
        provider: 'google',
      });
      const token = 'google-session-token';
      sessions.set(await sha256(token), { user_id: id });
      return { id, token };
    },
    prepare(sql: string) {
      let args: any[] = [];
      const statement = {
        bind(...values: any[]) {
          args = values;
          return statement;
        },
        async first() {
          if (sql.includes('FROM sessions s JOIN users u')) {
            const session = sessions.get(args[0]);
            if (!session) return null;
            const user = [...users.values()].find((u) => u.id === session.user_id);
            return user ? { ...user } : null;
          }
          if (sql.includes('FROM users WHERE lower(email)')) {
            const user = users.get(String(args[0]).toLowerCase());
            return user ? { ...user } : null;
          }
          throw new Error(`Unexpected first() query: ${sql}`);
        },
        async run() {
          if (sql.startsWith('INSERT INTO users')) {
            const [id, email, passwordHash, , , name] = args;
            users.set(email, {
              id,
              email,
              password_hash: passwordHash,
              display_name: name,
              avatar_url: null,
              provider: 'email',
            });
          } else if (sql.startsWith('INSERT INTO profiles')) {
            // no-op
          } else if (sql.startsWith('INSERT INTO sessions')) {
            const [, userId, tokenHash] = args;
            sessions.set(tokenHash, { user_id: userId });
          } else if (sql.startsWith('UPDATE users SET password_hash')) {
            const [passwordHash, , id] = args;
            const user = [...users.values()].find((u) => u.id === id);
            if (user) user.password_hash = passwordHash;
          } else if (sql.startsWith('UPDATE users SET last_sign_in_at')) {
            // no-op
          } else if (sql.startsWith('DELETE FROM sessions WHERE user_id')) {
            for (const [hash, session] of sessions) {
              if (session.user_id === args[0]) sessions.delete(hash);
            }
          } else {
            throw new Error(`Unexpected run() query: ${sql}`);
          }
          return { success: true };
        },
      };
      return statement;
    },
  };
  return db;
}

const env = (db: any) => ({ DB: db, ASSETS: { fetch: async () => new Response('asset') } });

const post = (path: string, body: unknown, cookie?: string) =>
  new Request(`https://www.booknomics.com${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(cookie ? { cookie: `bn_session=${cookie}` } : {}),
    },
    body: JSON.stringify(body),
  });

describe('set-password for Google-created accounts', () => {
  it('rejects signed-out requests', async () => {
    const db = makeDb();
    const response = await authWorker.fetch(post('/api/auth/set-password', { password: 'long-enough-1' }), env(db) as any);
    expect(response.status).toBe(401);
  });

  it('lets a Google user set a password, then sign in with email and password', async () => {
    const db = makeDb();
    const { token } = await db.addGoogleUser('reader@example.com');

    // Before: email/password login can never work (no password stored).
    const before = await authWorker.fetch(
      post('/api/auth/login', { email: 'reader@example.com', password: 'my-new-password' }),
      env(db) as any,
    );
    expect(before.status).toBe(401);

    const set = await authWorker.fetch(
      post('/api/auth/set-password', { password: 'my-new-password' }, token),
      env(db) as any,
    );
    expect(set.status).toBe(200);
    const payload = await set.json() as any;
    expect(payload.user.has_password).toBe(true);
    expect(set.headers.get('set-cookie')).toContain('bn_session=');

    // The old Google session was replaced, not left valid alongside.
    expect(db.sessions.size).toBe(1);

    // After: the same email and password now sign in.
    const after = await authWorker.fetch(
      post('/api/auth/login', { email: 'reader@example.com', password: 'my-new-password' }),
      env(db) as any,
    );
    expect(after.status).toBe(200);
  });

  it('requires the current password to change an existing password', async () => {
    const db = makeDb();
    const signup = await authWorker.fetch(
      post('/api/auth/signup', { email: 'writer@example.com', password: 'first-password', name: 'Writer' }),
      env(db) as any,
    );
    expect(signup.status).toBe(201);
    const cookie = signup.headers.get('set-cookie') || '';
    const token = cookie.match(/bn_session=([^;]+)/)?.[1] || '';
    expect(token).not.toBe('');

    const wrong = await authWorker.fetch(
      post('/api/auth/set-password', { password: 'second-password', currentPassword: 'not-it' }, decodeURIComponent(token)),
      env(db) as any,
    );
    expect(wrong.status).toBe(401);

    const right = await authWorker.fetch(
      post('/api/auth/set-password', { password: 'second-password', currentPassword: 'first-password' }, decodeURIComponent(token)),
      env(db) as any,
    );
    expect(right.status).toBe(200);

    const oldLogin = await authWorker.fetch(
      post('/api/auth/login', { email: 'writer@example.com', password: 'first-password' }),
      env(db) as any,
    );
    expect(oldLogin.status).toBe(401);

    const newLogin = await authWorker.fetch(
      post('/api/auth/login', { email: 'writer@example.com', password: 'second-password' }),
      env(db) as any,
    );
    expect(newLogin.status).toBe(200);
  });

  it('rejects passwords shorter than 8 characters', async () => {
    const db = makeDb();
    const { token } = await db.addGoogleUser('short@example.com');
    const response = await authWorker.fetch(
      post('/api/auth/set-password', { password: 'short' }, token),
      env(db) as any,
    );
    expect(response.status).toBe(400);
  });
});
