import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import type { Hono } from 'hono';
import {
  type App,
  type C,
  authDisabled,
  encode,
  equalDigest,
  fail,
  json,
  origin,
  owner,
  random,
  sha,
  sql,
} from './core';

const cookie = 'adeck_session';
// A pending app code must not cross from a private network into authenticated mode.
const appChallenge = (c: C, value: string) => (authDisabled(c) ? 'disabled:' + value : value);
async function authenticate(c: C, token: string) {
  if (!token) return false;
  const hash = await sha(token);
  c.set('digest', hash);
  if (c.env.AUTH_TOKEN && equalDigest(c, hash, await sha(c.env.AUTH_TOKEN))) return true;
  return !!(await sql(
    c,
    "SELECT 1 FROM tokens WHERE digest=? AND kind!='code' AND (expires IS NULL OR expires>?)",
    hash,
    Date.now(),
  ).first());
}
async function issue(c: C, kind: string, seconds: number, challenge: string | null = null) {
  const token = random() + random();
  await sql(
    c,
    'INSERT INTO tokens(digest,kind,expires,challenge) VALUES(?,?,?,?)',
    await sha(token),
    kind,
    Date.now() + seconds * 1000,
    challenge,
  ).run();
  return token;
}
export function auth(app: Hono<App>) {
  app.use('*', async (c, next) => {
    const header = c.req.header('Authorization');
    const source = c.req.header('Origin');
    if (
      source &&
      source !== origin(c) &&
      (!['GET', 'HEAD'].includes(c.req.method) || c.req.header('Upgrade'))
    )
      fail(403, 'Origin mismatch');
    c.set(
      'owner',
      authDisabled(c) ||
        (await authenticate(
          c,
          header ? header.match(/^Bearer (.+)$/i)?.[1] || '' : getCookie(c, cookie) || '',
        )),
    );
    await next();
  });
  app.post('/api/login', async (c) => {
    if (authDisabled(c)) return c.json({ ok: true });
    const { token } = await json(c);
    if (typeof token !== 'string' || !(await authenticate(c, token))) fail(401, 'Invalid token');
    const maxAge = 86400 * 7;
    setCookie(c, cookie, await issue(c, 'session', maxAge), {
      httpOnly: true,
      secure: origin(c).startsWith('https:'),
      sameSite: 'Strict',
      path: '/',
      maxAge,
    });
    return c.json({ ok: true });
  });
  app.post('/api/logout', async (c) => {
    owner(c);
    if (authDisabled(c)) return c.json({ ok: true });
    await sql(c, 'DELETE FROM tokens WHERE digest=?', c.get('digest')).run();
    deleteCookie(c, cookie, { path: '/' });
    return c.json({ ok: true });
  });
  app.get('/auth/app', async (c) => {
    const { state, challenge } = c.req.query();
    if (!state || !challenge || !/^[-_A-Za-z0-9]{43}$/.test(challenge))
      fail(400, 'Invalid PKCE request');
    if (!c.get('owner'))
      return c.redirect('/?signin=' + encodeURIComponent(new URL(c.req.url).search));
    const code = await issue(c, 'code', 120, appChallenge(c, challenge));
    return c.redirect('/auth/app/callback?' + new URLSearchParams({ state, code }));
  });
  app.post('/auth/app/token', async (c) => {
    const { code, verifier } = await json(c);
    if (typeof code !== 'string' || typeof verifier !== 'string')
      fail(400, 'Missing code or verifier');
    const challenge = btoa(
      String.fromCharCode(
        ...new Uint8Array(await crypto.subtle.digest('SHA-256', encode(verifier))),
      ),
    )
      .replaceAll('+', '-')
      .replaceAll('/', '_')
      .replace(/=+$/, '');
    const used = await sql(
      c,
      "DELETE FROM tokens WHERE kind='code' AND digest=? AND challenge=? AND expires>? RETURNING digest",
      await sha(code),
      appChallenge(c, challenge),
      Date.now(),
    ).first();
    if (!used) fail(403, 'Invalid or expired code');
    // Give the client a placeholder without minting a lasting credential.
    const token = authDisabled(c) ? random() : await issue(c, 'app', 90 * 86400);
    return c.json({ token, login: 'owner' });
  });
  app.get('/api/me', (c) => {
    owner(c);
    const me = { id: 'personal', login: 'owner', plan: 'free' };
    return c.json(authDisabled(c) ? { ...me, authDisabled: true } : me);
  });
  app.get('/api/billing', (c) => {
    owner(c);
    return c.json({ plan: 'free' });
  });
  app.put('/api/hub-keys', async (c) => {
    owner(c);
    const { hostId, publicKey } = await json(c);
    if (typeof hostId !== 'string' || typeof publicKey !== 'string') fail(400, 'Invalid host');
    await sql(c, 'INSERT OR REPLACE INTO machines VALUES(?,?)', hostId, publicKey).run();
    return c.json({ ok: true });
  });
  app.get('/api/hub-keys', async (c) => {
    owner(c);
    return c.json({ keys: (await sql(c, 'SELECT * FROM machines').all()).results });
  });
  for (const path of ['/api/inbox', '/api/offline/pending', '/api/continue-queue']) {
    app.get(path, (c) => {
      owner(c);
      return c.json({ items: [], pending: [], queue: [] });
    });
  }
}
