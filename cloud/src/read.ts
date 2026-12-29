import type { Hono } from 'hono';
import {
  type App,
  type C,
  type Row,
  access,
  fail,
  info,
  iso,
  json,
  lookup,
  owner,
  random,
  sql,
} from './core';
import { grant } from './content';

type Message = { id: string; author: string; text: string; at: string; deleted?: boolean };
type Thread = { id: string; anchor: unknown; status: string; statusAt: string; messages: Message[] };
async function payloadFor(c: C, a: Row, version = a.version) {
  if (!version) return null;
  const hash = await sql(
    c,
    'SELECT payload FROM versions WHERE artifact=? AND number=?',
    a.id,
    version,
  ).first<string>('payload');
  if (!hash) fail(404, 'Unknown snapshot');
  const object = await c.env.BLOBS.get(hash);
  if (!object) fail(503, 'Snapshot unavailable');
  return object.json<Record<string, any>>();
}
async function comments(c: C, a: Row, payload: Record<string, any> | null) {
  const threads = new Map<string, Thread>();
  if (Array.isArray(payload?.comments?.threads)) {
    for (const t of payload.comments.threads)
      if (t.id && Array.isArray(t.messages)) threads.set(t.id, t);
  }
  const rows = await sql(c, 'SELECT * FROM comments WHERE artifact=? ORDER BY rowid', a.id).all<{
    thread: string;
    anchor: string | null;
    body: string;
    at: string;
  }>();
  for (const row of rows.results) {
    if (row.anchor)
      threads.set(row.thread, {
        id: row.thread,
        anchor: JSON.parse(row.anchor),
        status: 'open',
        statusAt: row.at,
        messages: [],
      });
    const t = threads.get(row.thread),
      message = JSON.parse(row.body);
    if (!t) continue;
    const old = t.messages.findIndex((m) => m.id === message.id);
    if (old >= 0) t.messages[old] = message;
    else t.messages.push(message);
  }
  const signedIn = c.get('owner');
  return { threads: [...threads.values()], signedIn, canComment: signedIn, canRemove: signedIn };
}
export function reading(app: Hono<App>) {
  app.use('/api/a/:id/*', async (c, next) => {
    const row = await lookup(c, c.req.param('id'));
    access(c, row);
    c.set('row', row);
    await next();
  });
  app.get('/api/a/:id/ref', async (c) => {
    const a = c.get('row');
    const payload = a.type === 'verify' ? await payloadFor(c, a) : null;
    return c.json({ status: 'ok', title: a.title, type: a.type, tally: payload?.tally });
  });
  app.get('/api/a/:id/comments', async (c) => {
    const a = c.get('row');
    return c.json(await comments(c, a, await payloadFor(c, a)));
  });
  app.post('/api/a/:id/comments', async (c) => {
    owner(c);
    const a = c.get('row'),
      b = await json(c),
      id = random(),
      now = iso();
    let anchor = b.anchor,
      thread = id,
      text = b.text;
    if (b.op === 'reply') {
      const page = await comments(c, a, await payloadFor(c, a));
      if (!page.threads.some((t) => t.id === b.threadId)) fail(404, 'Unknown thread');
      thread = b.threadId;
      anchor = null;
    } else if (b.op === 'answer' && typeof b.ask === 'string') {
      anchor = { blockId: '*', ask: b.ask, choice: b.choice, answer: b.answer };
      text = b.answer || [b.choice].flat().join(', ') || '—';
    } else if (b.op !== 'create' || !anchor || typeof anchor !== 'object') fail(400, 'Invalid comment');
    if (typeof text !== 'string' || !text.trim()) fail(400, 'Text required');
    const body = JSON.stringify({ id, author: 'human', name: 'Owner', text, at: now });
    await sql(
      c,
      'INSERT INTO comments VALUES(?,?,?,?,?,?)',
      a.id,
      thread,
      id,
      anchor ? JSON.stringify(anchor) : null,
      body,
      now,
    ).run();
    return c.json({ id, threadId: thread });
  });
  app.delete('/api/a/:id/comments/:thread/:message', async (c) => {
    owner(c);
    const a = c.get('row'),
      { thread, message } = c.req.param();
    const page = await comments(c, a, await payloadFor(c, a));
    const m = page.threads.find((t) => t.id === thread)?.messages.find((m) => m.id === message);
    if (!m) fail(404, 'Unknown message');
    const body = JSON.stringify({ ...m, deleted: true, text: '' });
    await sql(
      c,
      `INSERT INTO comments VALUES(?,?,?,NULL,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body
 WHERE comments.artifact=excluded.artifact AND comments.thread=excluded.thread`,
      a.id,
      thread,
      message,
      body,
      iso(),
    ).run();
    return c.json({ ok: true });
  });
  app.get('/api/a/:id', async (c) => {
    const a = await lookup(c, c.req.param('id')),
      scope = access(c, a),
      q = c.req.query(),
      semantic = q.semantic === '1';
    if (!a.version && semantic)
      return c.json(
        { code: 'artifact_unpublished', error: 'This artifact is not published.', artifact: info(c, a) },
        409,
      );
    const version = q.snapshot ? Number(q.snapshot.replace(/^v/, '')) : a.version;
    if (q.snapshot && (!version || !Number.isSafeInteger(version))) fail(400, 'Invalid snapshot');
    if (version !== a.version) owner(c);
    const payload = await payloadFor(c, a, version);
    const base = version ? await grant(c, a, version, scope) : null;
    const files = version
      ? (
          await sql(
            c,
            'SELECT path,hash FROM files WHERE artifact=? AND version=? ORDER BY path',
            a.id,
            version,
          ).all<{ path: string; hash: string }>()
        ).results
      : [];
    const pages = payload?.pages;
    const home = pages?.home || 'index';
    const missing = !!q.page && q.page !== 'index' && !pages?.order?.includes(q.page);
    const page = missing ? home : q.page || home;
    if (a.type === 'document' && payload && pages) {
      payload.page = page;
      payload.pageMissing = missing;
      if (page !== 'index') {
        const stateFile = files.find((f) => f.path === 'pages/' + page + '.state.json');
        const object = stateFile && (await c.env.BLOBS.get(stateFile.hash));
        if (!object) fail(503, 'Page state unavailable');
        payload.state = (await object.json<{ state: unknown }>()).state;
      }
    }
    const path = page === 'index' ? 'doc.xml' : 'pages/' + page + '.xml';
    const doc = a.type === 'document' && files.find((f) => f.path === path);
    if (a.type === 'document' && q.page && !doc) fail(404, 'Page not found');
    let content: string | undefined;
    if (doc && q.detail === '1') {
      const source = await c.env.BLOBS.get(doc.hash);
      if (!source) fail(503, 'Source unavailable');
      content = await source.text();
    }
    const refs = await sql(c, 'SELECT target FROM refs WHERE artifact=?', a.id).all<{
      target: string;
    }>();
    return c.json({
      ...info(c, a),
      version,
      owner: c.get('owner'),
      access: scope,
      contentBase: base,
      files: files.map((f) => f.path),
      refs: refs.results.map((r) => r.target),
      ...(semantic
        ? {
            schema: 'ryugi.cloud-read/v1',
            snapshot: 'v' + version,
            content,
            ...(q['no-comments'] === '1' ? {} : { comments: await comments(c, a, payload) }),
          }
        : { payload, manifest: files }),
    });
  });
}
