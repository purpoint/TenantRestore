import { createHash, randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyRequest, onRequestHookHandler } from 'fastify';
import type { Pool } from 'pg';
import type { IdentityProvider, LoginRequest } from './oidc';

const sessionCookie = '__Host-tenantrestore';
const loginCookie = '__Host-tenantrestore-login';
const sessionLifetime = 8 * 60 * 60;
const loginLifetime = 10 * 60;

interface Member {
  company_id: string;
  company_name: string;
  role: 'viewer' | 'admin';
}

function opaqueToken() {
  return randomBytes(32).toString('base64url');
}

function hash(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

function cookie(name: string, value: string, maxAge: number) {
  return `${name}=${value}; Max-Age=${maxAge}; Path=/; HttpOnly; Secure; SameSite=Lax`;
}

function tokenFromCookie(request: FastifyRequest, name: string) {
  const prefix = name + '=';
  const value = request.headers.cookie?.split(';').map((part) => part.trim())
    .find((part) => part.startsWith(prefix))?.slice(prefix.length);
  return value && /^[A-Za-z0-9_-]{43}$/.test(value) ? value : undefined;
}

export function companyAuthentication(db: Pool, origin: string, provider: IdentityProvider) {
  async function member(request: FastifyRequest) {
    const token = tokenFromCookie(request, sessionCookie);
    if (!token) return undefined;
    const { rows: [identity] } = await db.query<Member>(
      `SELECT m.company_id, c.name AS company_name, m.role
       FROM company_sessions s
       JOIN company_members m ON m.id = s.member_id
       JOIN companies c ON c.id = m.company_id
       WHERE s.token_hash = $1 AND s.expires_at > now() AND m.issuer = $2`,
      [hash(token), provider.issuer],
    );
    return identity;
  }

  const authenticate: onRequestHookHandler = async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const identity = await member(request);
    if (!identity) return reply.code(401).send({ error: 'Sign in required' });
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      if (request.headers.origin !== origin || identity.role !== 'admin') {
        return reply.code(403).send({ error: 'Forbidden' });
      }
    }
    request.companyId = identity.company_id;
  };

  function register(app: FastifyInstance) {
    app.get('/session', async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      return { mode: 'company', user: await member(request) ?? null };
    });

    app.get('/auth/login', async (_request, reply) => {
      const state = opaqueToken();
      const login = await provider.begin(state);
      await db.query('DELETE FROM oidc_login_requests WHERE expires_at <= now()');
      await db.query(
        `INSERT INTO oidc_login_requests (state_hash, verifier, nonce, expires_at)
         VALUES ($1, $2, $3, now() + $4 * interval '1 second')`,
        [hash(state), login.verifier, login.nonce, loginLifetime],
      );
      return reply.header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer')
        .header('Set-Cookie', cookie(loginCookie, state, loginLifetime)).redirect(login.url.href);
    });

    app.get('/auth/callback', async (request, reply) => {
      reply.header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer')
        .header('Set-Cookie', cookie(loginCookie, '', 0));
      const state = tokenFromCookie(request, loginCookie);
      const callback = new URL('/auth/callback', origin);
      callback.search = request.url.split('?').slice(1).join('?');
      if (!state || callback.searchParams.get('state') !== state) return reply.redirect('/?signin=failed');

      const { rows: [login] } = await db.query<LoginRequest>(
        `DELETE FROM oidc_login_requests WHERE state_hash = $1 AND expires_at > now()
         RETURNING verifier, nonce`,
        [hash(state)],
      );
      if (!login) return reply.redirect('/?signin=failed');

      let subject: string;
      try {
        subject = await provider.finish(callback, state, login);
      } catch {
        return reply.redirect('/?signin=failed');
      }
      const token = opaqueToken();
      const { rowCount } = await db.query(
        `INSERT INTO company_sessions (token_hash, member_id, expires_at)
         SELECT $1, id, now() + $2 * interval '1 second' FROM company_members
         WHERE issuer = $3 AND subject = $4`,
        [hash(token), sessionLifetime, provider.issuer, subject],
      );
      if (!rowCount) return reply.redirect('/?signin=denied');

      // Successful sign-in replaces the current browser session and removes expired rows.
      const previous = tokenFromCookie(request, sessionCookie);
      await db.query('DELETE FROM company_sessions WHERE expires_at <= now() OR token_hash = $1', [
        previous ? hash(previous) : null,
      ]);
      return reply.header('Set-Cookie', cookie(sessionCookie, token, sessionLifetime)).redirect('/');
    });

    app.post('/auth/logout', async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      if (request.headers.origin !== origin) return reply.code(403).send({ error: 'Forbidden' });
      const token = tokenFromCookie(request, sessionCookie);
      if (token) await db.query('DELETE FROM company_sessions WHERE token_hash = $1', [hash(token)]);
      return reply.header('Set-Cookie', cookie(sessionCookie, '', 0)).code(204).send();
    });
  }

  return { authenticate, register };
}
