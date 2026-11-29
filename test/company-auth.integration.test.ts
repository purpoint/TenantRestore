import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { test } from 'node:test';
import { inspect } from 'node:util';
import { Pool } from 'pg';
import { buildApp } from '../src/app';
import { companyAuthentication } from '../src/company-auth';
import { claimDatabaseMode } from '../src/deployment';
import { migrate } from '../src/migrate';
import { discoverIdentityProvider } from '../src/oidc';

test('company sign-in uses verified OIDC subjects and scopes authenticated access', async (t) => {
  const connectionString = process.env.TEST_DATABASE_URL;
  assert.ok(connectionString, 'Set TEST_DATABASE_URL to a PostgreSQL test database.');
  const schema = 'company_auth_test_' + randomUUID().replaceAll('-', '');
  const admin = new Pool({ connectionString });
  const db = new Pool({ connectionString, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    try {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await admin.end();
    }
  });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  await migrate(db);
  await claimDatabaseMode(db, 'company');
  await assert.rejects(claimDatabaseMode(db, 'demo'), /other deployment mode/);

  const origin = 'https://app.example.test';
  const issuer = 'https://oidc.example.test/';
  const clientId = 'test-tenantrestore';
  const secret = 'test-client-secret';
  for (const [key, value] of [
    ['OIDC_ISSUER', issuer], ['OIDC_CLIENT_ID', clientId], ['OIDC_CLIENT_SECRET', secret],
  ]) {
    const existing = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (existing === undefined) delete process.env[key];
      else process.env[key] = existing;
    });
  }

  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const publicJwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key', alg: 'RS256', use: 'sig' };
  const codes = new Map<string, { subject: string; authorization: URL; invalidSignature: boolean }>();
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');

  // Mock the HTTPS identity provider. Use the actual OIDC client for PKCE and signed token validation.
  t.mock.method(globalThis, 'fetch', async (input: URL | Request | string, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    assert.equal(url.origin + '/', issuer);
    if (url.pathname === '/.well-known/openid-configuration') {
      return Response.json({
        issuer,
        authorization_endpoint: issuer + 'authorize',
        token_endpoint: issuer + 'oauth/token',
        jwks_uri: issuer + 'jwks',
        response_types_supported: ['code'],
        id_token_signing_alg_values_supported: ['RS256'],
        token_endpoint_auth_methods_supported: ['client_secret_basic'],
        code_challenge_methods_supported: ['S256'],
      });
    }
    if (url.pathname === '/jwks') return Response.json({ keys: [publicJwk] });
    assert.equal(url.pathname, '/oauth/token');
    const authorization = new Headers(init?.headers).get('authorization');
    assert.ok(authorization && authorization.startsWith('Basic '));
    const credentials = Buffer.from(authorization.slice(6), 'base64').toString().split(':');
    assert.deepEqual(credentials.map(decodeURIComponent), [clientId, secret]);
    const params = new URLSearchParams(String(init?.body));
    const code = params.get('code') ?? '';
    const login = codes.get(code);
    if (!login || !codes.delete(code)) throw new Error('Unknown or reused code.');
    assert.equal(params.get('redirect_uri'), origin + '/auth/callback');
    assert.equal(createHash('sha256').update(params.get('code_verifier')!).digest('base64url'),
      login.authorization.searchParams.get('code_challenge'));
    const issued = Math.floor(Date.now() / 1000);
    const claims = {
      iss: issuer, sub: login.subject, aud: clientId, iat: issued, exp: issued + 300,
      nonce: login.authorization.searchParams.get('nonce'),
    };
    const payload = encode({ alg: 'RS256', kid: publicJwk.kid }) + '.' + encode(claims);
    const signature = login.invalidSignature ? 'invalid' : sign('RSA-SHA256', Buffer.from(payload), privateKey).toString('base64url');
    return Response.json({ access_token: 'test-access-token', token_type: 'Bearer', id_token: payload + '.' + signature });
  });

  await db.query("INSERT INTO companies (slug, name) VALUES ('alpha', 'Alpha'), ('beta', 'Beta')");
  await db.query(
    `INSERT INTO company_members (issuer, subject, company_id, role)
     SELECT $1, v.subject, c.id, v.role
     FROM (VALUES ('alpha-admin', 'alpha', 'admin'), ('alpha-viewer', 'alpha', 'viewer'), ('beta-admin', 'beta', 'admin'))
     AS v(subject, slug, role) JOIN companies c ON c.slug = v.slug`,
    [issuer],
  );
  const provider = await discoverIdentityProvider(origin);
  let exchangeError: unknown;
  const app = buildApp(db, false, companyAuthentication(db, origin, {
    ...provider,
    async finish(...args) {
      try {
        return await provider.finish(...args);
      } catch (error) {
        exchangeError = error;
        throw error;
      }
    },
  }));
  t.after(() => app.close());

  function setCookies(value: unknown): string[] {
    if (typeof value === 'string') return [value];
    return Array.isArray(value) ? value.filter((part) => typeof part === 'string') : [];
  }

  async function login(subject: string, invalidSignature = false) {
    const started = await app.inject('/auth/login');
    assert.equal(started.statusCode, 302);
    const authorization = new URL(String(started.headers.location));
    assert.equal(authorization.searchParams.get('code_challenge_method'), 'S256');
    assert.ok(authorization.searchParams.get('nonce'));
    const [loginCookie] = setCookies(started.headers['set-cookie']);
    assert.match(loginCookie, /__Host-tenantrestore-login=.*HttpOnly; Secure; SameSite=Lax/);
    const code = randomUUID();
    codes.set(code, { subject, authorization, invalidSignature });
    const state = authorization.searchParams.get('state');
    assert.ok(state);
    const url = '/auth/callback?' + new URLSearchParams({ code, state });
    const cookie = loginCookie.split(';')[0];
    const finished = await app.inject({ url, headers: { cookie } });
    const session = setCookies(finished.headers['set-cookie']).find((value) => value.startsWith('__Host-tenantrestore='));
    return { finished, session, url, cookie };
  }

  assert.deepEqual((await app.inject('/session')).json(), { mode: 'company', user: null });
  const anonymous = await app.inject({ url: '/tasks', headers: { authorization: 'Bearer local-acme-task-token' } });
  assert.equal(anonymous.statusCode, 401);
  for (const [subject, invalidSignature, redirect] of [
    ['unknown-user', false, '/?signin=denied'], ['alpha-admin', true, '/?signin=failed'],
  ] as const) {
    const denied = await login(subject, invalidSignature);
    assert.equal(denied.finished.headers.location, redirect, inspect(exchangeError));
    assert.equal(denied.session, undefined);
  }

  const alpha = await login('alpha-admin');
  assert.equal(alpha.finished.headers.location, '/', inspect(exchangeError));
  assert.ok(alpha.session);
  assert.match(alpha.session, /HttpOnly; Secure; SameSite=Lax/);
  assert.match(setCookies(alpha.finished.headers['set-cookie'])[0], /__Host-tenantrestore-login=; Max-Age=0/);
  const replay = await app.inject({ url: alpha.url, headers: { cookie: alpha.cookie } });
  assert.equal(replay.headers.location, '/?signin=failed');
  const alphaHeaders = { cookie: alpha.session.split(';')[0], origin };
  const session = await app.inject({ url: '/session', headers: alphaHeaders });
  assert.equal(session.json().user.company_name, 'Alpha');
  assert.equal(session.json().user.role, 'admin');
  assert.equal(session.headers['cache-control'], 'no-store');

  const write = (headers: Record<string, string>) => app.inject({
    method: 'POST', url: '/tasks', headers, payload: { title: 'Alpha private task' },
  });
  assert.equal((await write({ ...alphaHeaders, origin: 'https://another.example.test' })).statusCode, 403);
  assert.equal((await write({ cookie: alphaHeaders.cookie })).statusCode, 403);
  const created = await write(alphaHeaders);
  assert.equal(created.statusCode, 201, created.body);

  const viewer = await login('alpha-viewer');
  assert.ok(viewer.session);
  const viewerHeaders = { cookie: viewer.session.split(';')[0], origin };
  const listed = await app.inject({ url: '/tasks', headers: viewerHeaders });
  assert.deepEqual(listed.json(), [created.json()]);
  assert.equal((await write(viewerHeaders)).statusCode, 403);
  const beta = await login('beta-admin');
  assert.ok(beta.session);
  const betaHeaders = { cookie: beta.session.split(';')[0], origin, 'x-company-id': session.json().user.company_id };
  assert.deepEqual((await app.inject({ url: '/tasks', headers: betaHeaders })).json(), []);
  assert.equal((await app.inject({
    method: 'PATCH', url: '/tasks/' + created.json().id, headers: betaHeaders, payload: { completed: true },
  })).statusCode, 404);

  await db.query("DELETE FROM company_members WHERE subject = 'alpha-viewer'");
  assert.equal((await app.inject({ url: '/tasks', headers: viewerHeaders })).statusCode, 401);
  await db.query("UPDATE company_sessions SET expires_at = now() - interval '1 second' WHERE member_id IN (SELECT id FROM company_members WHERE subject = 'beta-admin')");
  assert.equal((await app.inject({ url: '/tasks', headers: betaHeaders })).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url: '/auth/logout', headers: alphaHeaders })).statusCode, 204);
  assert.equal((await app.inject({ url: '/tasks', headers: alphaHeaders })).statusCode, 401);
});
