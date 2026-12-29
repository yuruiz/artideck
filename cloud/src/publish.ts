import type { Hono } from 'hono';
import {
  type App,
  type C,
  type Row,
  address,
  fail,
  info,
  iso,
  json,
  lookup,
  owner,
  random,
  selectRows,
  sha,
  sql,
} from './core';
import { safePath } from './content';

function expiry(b: Record<string, any>, previous: string | null, first: boolean, type: string) {
  if (b.expiresAt === null) return null;
  const days =
    b.expiresInDays ??
    (first ? (type === 'verify' ? 14 : b.purpose === 'investigation' ? 30 : null) : null);
  if (days === null) return previous;
  if (!Number.isInteger(days) || days < 1 || days > 366) fail(400, 'Invalid retention');
  return new Date(Date.now() + days * 86400000).toISOString();
}
function visibility(value: unknown) {
  if (value !== 'public' && value !== 'private') fail(400, 'Invalid visibility');
  return value;
}
async function list(c: C) {
  owner(c);
  const q = c.req.query();
  const filters = ['(a.expiresAt IS NULL OR a.expiresAt>?)'],
    args: unknown[] = [iso()];
  for (const k of ['type', 'visibility', 'project', 'space'])
    if (q[k]) {
      filters.push('a.' + k + '=?');
      args.push(q[k]);
    }
  const modules = c.req.queries('module');
  if (modules?.length) {
    filters.push(
      modules[0] === ''
        ? "a.modules='[]'"
        : 'EXISTS (SELECT 1 FROM json_each(a.modules) WHERE value IN (SELECT value FROM json_each(?)))',
    );
    if (modules[0] !== '') args.push(JSON.stringify(modules));
  }
  const where = filters.join(' AND ');
  const total = await sql(
    c,
    'SELECT COUNT(*) AS n FROM artifacts a WHERE ' + where,
    ...args,
  ).first<number>('n');
  const limit = Math.min(100, Math.max(1, Number(q.limit) || 100));
  if (!Number.isInteger(limit)) fail(400, 'Invalid limit');
  if (q.cursor) {
    const [date, id] = q.cursor.split('~');
    if (!date || !id) fail(400, 'Invalid cursor');
    filters.push('(a.updatedAt<? OR (a.updatedAt=? AND a.id>?))');
    args.push(date, date, id);
  }
  const rows = (
    await sql(
      c,
      selectRows + ' WHERE ' + filters.join(' AND ') + ' ORDER BY a.updatedAt DESC,a.id LIMIT ?',
      ...args,
      limit + 1,
    ).all<Row>()
  ).results;
  const artifacts = rows.slice(0, limit).map((row) => info(c, row));
  const last = artifacts.at(-1);
  return c.json({
    schema: 'ryugi.cloud-list/v1',
    artifacts,
    page: { total, nextCursor: rows.length > limit ? last!.updatedAt + '~' + last!.id : null },
  });
}
async function store(c: C, hash: string, data: ArrayBuffer | string) {
  // Refresh an existing hash before considering a new upload. The collector
  // removes its D1 row and queues deletion in a single transaction.
  if (await sql(c, 'UPDATE blobs SET created=? WHERE hash=? RETURNING hash', Date.now(), hash).first())
    return;
  if (await sql(c, 'SELECT 1 FROM garbage WHERE hash=?', hash).first())
    fail(503, 'Blob being retired, retry publication');
  await c.env.BLOBS.put(hash, data);
  await sql(c, 'INSERT OR IGNORE INTO blobs(hash,created) VALUES(?,?)', hash, Date.now()).run();
}
async function publish(c: C) {
  const row = c.get('row'),
    id = row.id,
    b = await json(c);
  const { files, payload, ...metadata } = b;
  if (
    !Array.isArray(files) ||
    files.some(
      (f) => !f || !safePath(f.path) || typeof f.hash !== 'string' || !/^[a-f0-9]{64}$/.test(f.hash),
    ) ||
    new Set(files.map((f) => f.path)).size !== files.length
  )
    fail(400, 'Invalid manifest');
  if (
    b.baseSourceHash &&
    row.sourceHash &&
    b.baseSourceHash !== row.sourceHash &&
    b.sourceHash !== row.sourceHash
  )
    fail(409, 'Cloud version changed', 'publish_behind');
  const manifest = JSON.stringify(files);
  if (manifest.length > 1500000) fail(413, 'Manifest too large');
  const missing = (
    await sql(
      c,
      "SELECT DISTINCT value->>'hash' AS hash FROM json_each(?) WHERE value->>'hash' NOT IN (SELECT hash FROM blobs)",
      manifest,
    ).all<{ hash: string }>()
  ).results.map((x) => x.hash);
  if (missing.length) return c.json({ code: 'missing_blobs', error: 'Missing blobs', missing }, 409);
  const version = (row.version ?? 0) + 1,
    now = iso();
  const data = JSON.stringify(payload ?? null),
    hash = await sha(data);
  await store(c, hash, data);
  const targets = new Set<string>();
  JSON.parse(data, (_, v) => {
    if (v?.type === 'ref' && typeof v.to === 'string' && address.test(v.to)) targets.add(v.to);
    return v;
  });
  const vis = visibility(b.visibility ?? row.visibility);
  const expires = expiry(b, row.expiresAt, !row.version && !row.expiresAt, row.type);
  const modules = Array.isArray(b.modules) ? JSON.stringify(b.modules) : row.modules;
  const statements = [
    sql(c, 'INSERT INTO versions VALUES(?,?,?,?,?)', id, version, now, hash, JSON.stringify(metadata)),
    sql(
      c,
      "INSERT INTO files SELECT ?,?,value->>'path',value->>'hash' FROM json_each(?)",
      id,
      version,
      manifest,
    ),
    sql(c, 'DELETE FROM refs WHERE artifact=?', id),
    sql(c, 'INSERT INTO refs SELECT ?,value FROM json_each(?)', id, JSON.stringify([...targets])),
    sql(
      c,
      `UPDATE artifacts SET title=?, version=?, sourceHash=?, visibility=?, onProfile=?, updatedAt=?,expiresAt=?,modules=?,epoch=CASE WHEN visibility<>? THEN ? ELSE epoch END WHERE id=?`,
      b.title ?? row.title,
      version,
      b.sourceHash ?? null,
      vis,
      Number(b.onProfile ?? row.onProfile),
      now,
      expires,
      modules,
      vis,
      random(),
      id,
    ),
  ];
  if (vis === 'public') statements.push(sql(c, 'DELETE FROM share_keys WHERE artifact=?', id));
  try {
    await c.env.DB.batch(statements);
  } catch (e) {
    if (String(e).includes('UNIQUE constraint failed: versions'))
      fail(409, 'Concurrent publication', 'publish_behind');
    throw e;
  }
  return c.json(info(c, await lookup(c, id)));
}
export function publishing(app: Hono<App>) {
  for (const path of ['/api/account/spaces', '/api/spaces'])
    app.get(path, async (c) => {
      owner(c);
      return c.json({ spaces: (await sql(c, 'SELECT * FROM spaces').all()).results });
    });
  app.post('/api/projects/transfer', async (c) => {
    owner(c);
    const { project, space } = await json(c);
    if (!(await sql(c, "SELECT id FROM spaces WHERE id=? AND kind='team'", space ?? null).first()))
      fail(404, 'Unknown space');
    const result = await sql(
      c,
      "UPDATE artifacts SET space=? WHERE project=? AND space='personal'",
      space,
      project ?? null,
    ).run();
    return c.json({ moved: result.meta.changes });
  });
  app.get('/api/account/artifacts', list);
  app.get('/api/artifacts', list);
  app.post('/api/artifacts', async (c) => {
    owner(c);
    const b = await json(c),
      id = b.id ?? random(),
      space = b.space ?? c.req.query('space') ?? 'personal';
    if (
      typeof id !== 'string' ||
      !address.test(id) ||
      typeof b.type !== 'string' ||
      !/^\w+$/.test(b.type)
    )
      fail(400, 'Invalid artifact');
    if (!(await sql(c, 'SELECT id FROM spaces WHERE id=?', space).first())) fail(404, 'Unknown space');
    await sql(
      c,
      `INSERT INTO artifacts(id,type,slug,project,title,visibility,onProfile,space,updatedAt,expiresAt,epoch,modules)
 VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`,
      id,
      b.type,
      b.slug ?? null,
      b.project ?? null,
      b.title ?? null,
      visibility(b.visibility ?? 'private'),
      Number(!!b.onProfile),
      space,
      iso(),
      expiry(b, null, false, b.type),
      random(),
      JSON.stringify(b.modules ?? []),
    ).run();
    const row = await lookup(c, id);
    if (row.type !== b.type) fail(409, 'Address already used');
    return c.json(info(c, row));
  });
  app.use('/api/artifacts/:id/*', async (c, next) => {
    owner(c);
    c.set('row', await lookup(c, c.req.param('id')));
    await next();
  });
  app.post('/api/artifacts/:id/seen', async (c) => {
    const { title } = await json(c);
    if (typeof title === 'string')
      await sql(
        c,
        'UPDATE artifacts SET title=?,updatedAt=? WHERE id=? AND version IS NULL',
        title,
        iso(),
        c.get('row').id,
      ).run();
    return c.json({ ok: true });
  });
  app.put('/api/artifacts/:id/blobs/:hash', async (c) => {
    const data = await c.req.arrayBuffer(),
      hash = c.req.param('hash');
    if ((await sha(data)) !== hash) fail(400, 'SHA-256 mismatch');
    await store(c, hash, data);
    return c.json({ ok: true });
  });
  app.post('/api/artifacts/:id/versions', publish);
  app.get('/api/artifacts/:id/share-key', (c) => c.json({ shareKey: info(c, c.get('row')).shareKey }));
  app.put('/api/artifacts/:id/share-key', async (c) => {
    const a = c.get('row'),
      b = await json(c);
    const rotate = b.regenerate || !a.key || (a.keyExpiry && a.keyExpiry <= iso());
    const term = b.expires ?? (rotate ? '7d' : null);
    if (term !== null && !['1d', '7d', '30d', 'never'].includes(term)) fail(400, 'Invalid expiry');
    const expires =
      term === null
        ? a.keyExpiry
        : term === 'never'
          ? null
          : new Date(Date.now() + parseInt(term) * 86400000).toISOString();
    const key = rotate ? random() : a.key;
    await c.env.DB.batch([
      sql(c, 'INSERT OR REPLACE INTO share_keys VALUES(?,?,?)', a.id, key, expires),
      sql(c, "UPDATE artifacts SET visibility='private',epoch=? WHERE id=?", random(), a.id),
    ]);
    return c.json({ shareKey: info(c, await lookup(c, a.id)).shareKey });
  });
  app.delete('/api/artifacts/:id/share-key', async (c) => {
    const a = c.get('row');
    await c.env.DB.batch([
      sql(c, 'DELETE FROM share_keys WHERE artifact=?', a.id),
      sql(c, "UPDATE artifacts SET visibility='private',epoch=? WHERE id=?", random(), a.id),
    ]);
    return c.json({ shareKey: null });
  });
  app.delete('/api/artifacts/:id', async (c) => {
    owner(c);
    const a = await lookup(c, c.req.param('id'));
    if (a.visibility === 'public' && c.req.query('public') !== '1')
      fail(409, 'Confirm public deletion', 'confirm_public');
    await sql(c, 'DELETE FROM artifacts WHERE id=?', a.id).run();
    return c.json({ ok: true, deleted: true, id: a.id });
  });
}
