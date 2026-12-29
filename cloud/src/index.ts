import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { type App, type Env, contentOrigin, fail, iso, lookup, origin, owner } from './core';
import { auth } from './auth';
import { content } from './content';
import { publishing } from './publish';
import { reading } from './read';
import { web } from './web';

const app = new Hono<App>();
app.onError((error, c) => {
  if (error instanceof HTTPException) return error.getResponse();
  console.error(error.message);
  return c.json({ error: 'Unexpected server error' }, 500);
});
app.get('/content/:id/:v/:exp/:sig/*', content);
app.use('*', async (c, next) => {
  if (c.env.CONTENT_ORIGIN && origin(c) === contentOrigin(c)) fail(404, 'Content only');
  await next();
  if (c.res.status !== 101) {
    c.header('Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('X-Content-Type-Options', 'nosniff');
  }
});
auth(app);
publishing(app);
reading(app);
web(app);
app.get('/api/relay/*', async (c) => {
  owner(c);
  if (!c.env.RELAY) fail(503, 'Relay disabled', 'relay_disabled');
  if (c.req.header('Upgrade')?.toLowerCase() !== 'websocket') fail(426, 'WebSocket required');
  const path = c.req.path;
  if (path.startsWith('/api/relay/a/')) await lookup(c, path.slice('/api/relay/a/'.length));
  else if (path !== '/api/relay/host') fail(404, 'Unknown relay');
  return c.env.RELAY.getByName('personal').fetch(c.req.raw);
});

export default {
  fetch: app.fetch,
  async scheduled(_event: ScheduledController | undefined, env: Env) {
    const now = Date.now();
    const result = await env.DB.batch<{ hash: string }>([
      env.DB.prepare('DELETE FROM tokens WHERE expires<=?').bind(Date.now()),
      env.DB.prepare('DELETE FROM artifacts WHERE expiresAt<=?').bind(iso()),
      env.DB.prepare(
        `INSERT INTO garbage
 SELECT hash,0 FROM blobs b WHERE created<?
 AND NOT EXISTS (SELECT 1 FROM files WHERE hash=b.hash)
 AND NOT EXISTS (SELECT 1 FROM versions WHERE payload=b.hash) LIMIT 500`,
      ).bind(now - 86400000),
      env.DB.prepare('DELETE FROM blobs WHERE hash IN (SELECT hash FROM garbage)'),
      env.DB.prepare(
        `UPDATE garbage SET lease=? WHERE hash IN
 (SELECT hash FROM garbage WHERE lease<? LIMIT 500) RETURNING hash`,
      ).bind(now + 1800000, now),
    ]);
    const hashes = result.at(-1)!.results.map((row) => String(row.hash));
    if (hashes.length) {
      await env.BLOBS.delete(hashes);
      await env.DB.prepare('DELETE FROM garbage WHERE hash IN (SELECT value FROM json_each(?))')
        .bind(JSON.stringify(hashes))
        .run();
    }
  },
};
