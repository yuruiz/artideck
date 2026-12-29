import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { on, once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { WebSocket } from 'ws';
import { nodeRuntime } from './node-runtime.mjs';

const app = 'https://deck.example.com',
  content = 'https://content.example.com';
const id = 'D'.repeat(21),
  path = '/api/artifacts/' + id,
  read = '/api/a/' + id;
const hash = (data) => createHash('sha256').update(data).digest('hex');
async function setup(t, options = {}) {
  const server = await nodeRuntime(options);
  t.after(server.dispose);
  return server;
}

test('Node requires owner authentication unless DISABLE_AUTH is exactly "1"', async (t) => {
  for (const DISABLE_AUTH of [undefined, '0', 'true', '1 ']) {
    await assert.rejects(setup(t, { DISABLE_AUTH, AUTH_TOKEN: undefined }), /AUTH_TOKEN/);
    const { origin, headers } = await setup(t, { DISABLE_AUTH });
    assert.equal((await fetch(origin + '/api/me')).status, 401);
    assert.equal((await fetch(origin + '/api/account/artifacts')).status, 401);
    assert.equal((await fetch(origin + '/api/artifacts', { method: 'POST' })).status, 401);
    assert.deepEqual(await (await fetch(origin + '/api/me', { headers })).json(), {
      id: 'personal',
      login: 'owner',
      plan: 'free',
    });
    assert.match(await (await fetch(origin + '/')).text(), /data-auth-disabled="false"/);
  }
  await assert.rejects(
    setup(t, { DISABLE_AUTH: '1', CONTENT_SIGNING_KEY: ' ' }),
    /CONTENT_SIGNING_KEY/,
  );
});

test('DISABLE_AUTH=1 opens the private library and viewer without creating sessions', async (t) => {
  const { origin, db } = await setup(t, { DISABLE_AUTH: '1', AUTH_TOKEN: undefined });
  const me = { id: 'personal', login: 'owner', plan: 'free', authDisabled: true };
  for (const headers of [{}, { Authorization: 'Bearer ok' }]) {
    const response = await fetch(origin + '/api/me', { headers });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), me);
  }
  for (const route of ['/api/login', '/api/logout']) {
    const response = await fetch(origin + route, { method: 'POST' });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
    assert.equal(response.headers.get('set-cookie'), null);
  }
  assert.equal(await db.prepare('SELECT COUNT(*) n FROM tokens').first('n'), 0);
  const created = await fetch(origin + '/api/artifacts', {
    method: 'POST',
    headers: { Origin: origin },
    body: JSON.stringify({ id, type: 'document' }),
  });
  assert.equal(created.status, 200);
  const list = await fetch(origin + '/api/account/artifacts');
  assert.equal(list.status, 200);
  assert.equal((await list.json()).artifacts[0].id, id);
  assert.equal((await (await fetch(origin + read)).json()).access, 'owner');
  for (const route of ['/', '/a/' + id]) {
    const response = await fetch(origin + route);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /data-auth-disabled="true"/);
  }
  const htmlDoc = '<!doctype html><html><body><main><h2>Card</h2></main></body></html>';
  const htmlHash = hash(htmlDoc);
  assert.equal(
    (
      await fetch(origin + path + '/blobs/' + htmlHash, {
        method: 'PUT',
        headers: { Origin: origin },
        body: htmlDoc,
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await fetch(origin + path + '/versions', {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ files: [{ path: 'index.html', hash: htmlHash }] }),
      })
    ).status,
    200,
  );
  const viewed = await (await fetch(origin + read)).json();
  assert.equal(await (await fetch(viewed.contentBase + 'index.html')).text(), htmlDoc);
  assert.match(
    await (await fetch(viewed.contentBase + 'index.html?bridge=1')).text(),
    /__adeck_cloud_bridge/,
  );
  const createdComment = await (
    await fetch(origin + read + '/comments', {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        op: 'create',
        anchor: { route: '/index.html', viewport: { w: 390, h: 844 }, kind: 'page' },
        text: 'Looks clean on mobile',
      }),
    })
  ).json();
  assert.ok(createdComment.threadId);
  const reply = await (
    await fetch(origin + read + '/comments', {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ op: 'reply', threadId: createdComment.threadId, text: 'Agreed' }),
    })
  ).json();
  assert.equal(
    (
      await fetch(origin + read + '/comments/' + createdComment.threadId + '/' + reply.id, {
        method: 'DELETE',
        headers: { Origin: origin },
      })
    ).status,
    200,
  );
  const commentsState = await (await fetch(origin + read + '/comments')).json();
  assert.equal(commentsState.canComment, true);
  assert.equal(commentsState.canRemove, true);
  assert.equal(commentsState.threads[0].messages[0].text, 'Looks clean on mobile');
  assert.equal(commentsState.threads[0].messages[1].deleted, true);
});

test('DISABLE_AUTH=1 app codes and tokens stop working when authentication resumes', async (t) => {
  const dir = mkdtempSync('/tmp/adeck-auth-');
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const open = await nodeRuntime({ DATA_DIR: dir, DISABLE_AUTH: '1' });
  const verifier = 'x'.repeat(43);
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  async function code() {
    const res = await fetch(open.origin + '/auth/app?state=test&challenge=' + challenge, {
      redirect: 'manual',
    });
    assert.equal(res.status, 302);
    return new URL(res.headers.get('location'), open.origin).searchParams.get('code');
  }
  const exchange = (origin, code) =>
    fetch(origin + '/auth/app/token', { method: 'POST', body: JSON.stringify({ code, verifier }) });
  let token, pending;
  try {
    pending = await code();
    const res = await exchange(open.origin, await code());
    assert.equal(res.status, 200);
    token = (await res.json()).token;
    assert.ok(token);
  } finally {
    await open.dispose();
  }
  const secured = await nodeRuntime({ DATA_DIR: dir });
  try {
    assert.equal((await exchange(secured.origin, pending)).status, 403);
    const headers = { Authorization: 'Bearer ' + token };
    assert.equal((await fetch(secured.origin + '/api/me', { headers })).status, 401);
  } finally {
    await secured.dispose();
  }
});

test(
  'DISABLE_AUTH=1 allows tokenless Relay but rejects foreign POST and upgrade origins',
  {
    timeout: 10000,
  },
  async (t) => {
    const { origin } = await setup(t, { DISABLE_AUTH: '1', AUTH_TOKEN: undefined });
    const foreign = 'https://evil.example';
    const response = await fetch(origin + '/api/artifacts', {
      method: 'POST',
      headers: { Origin: foreign },
      body: JSON.stringify({ id, type: 'document' }),
    });
    assert.equal(response.status, 403);
    const url = origin.replace('http:', 'ws:') + '/api/relay/host';
    const denied = new WebSocket(url, { origin: foreign });
    await assert.rejects(once(denied, 'open'), /Unexpected server response: 403/);
    const host = new WebSocket(url);
    await once(host, 'open');
    try {
      host.send('ping');
      const [message] = await once(host, 'message');
      assert.equal(message.toString(), 'pong');
    } finally {
      host.terminate();
    }
  },
);

test('Node publication, multi-page state, comments, keys, snapshots, deletion and retention', async (t) => {
  const { origin, headers, dir, db, scheduled } = await setup(t);
  async function api(route, method = 'GET', data, status = 200, auth = headers) {
    const res = await fetch(origin + route, {
      method,
      headers: auth,
      body: typeof data === 'string' ? data : JSON.stringify(data),
    });
    const result = await res.json();
    assert.equal(res.status, status, JSON.stringify(result));
    return result;
  }
  await api('/api/me', 'GET', undefined, 401, {});
  await api('/api/artifacts', 'POST', { id, type: 'document' });
  const docs = {
    'doc.xml': '<doc>Home</doc>',
    'pages/extra.xml': '<doc>Extra</doc>',
    'pages/extra.state.json': JSON.stringify({ state: { title: 'Extra' } }),
  };
  const files = Object.entries(docs).map(([path, data]) => ({ path, hash: hash(data) }));
  const version = { files, payload: { pages: { home: 'index', order: ['index', 'extra'] } } };
  const missing = await api(path + '/versions', 'POST', version, 409);
  assert.equal(missing.code, 'missing_blobs');
  assert.deepEqual(missing.missing.sort(), files.map((f) => f.hash).sort());
  await api(path + '/blobs/' + files[0].hash, 'PUT', 'bad', 400);
  for (const file of files) await api(path + '/blobs/' + file.hash, 'PUT', docs[file.path]);
  const h = files[0].hash,
    stored = dir + '/blobs/' + h.slice(0, 2) + '/' + h;
  assert.equal(readFileSync(stored, 'utf8'), docs['doc.xml']);
  assert.equal((await api(path + '/versions', 'POST', version)).version, 1);
  await api(read, 'GET', undefined, 403, {});
  assert.equal((await api(read + '?page=extra')).payload.state.title, 'Extra');
  assert.equal(
    (await api(read + '?page=extra&semantic=1&detail=1')).content,
    docs['pages/extra.xml'],
  );
  const comments = read + '/comments';
  const { threadId } = await api(comments, 'POST', {
    op: 'create',
    anchor: { blockId: 'one' },
    text: 'hi',
  });
  await api(comments, 'POST', { op: 'reply', threadId, text: 'ok' });
  assert.equal((await api(comments)).threads[0].messages[1].text, 'ok');
  const keyPath = path + '/share-key';
  const key = (await api(keyPath, 'PUT', {})).shareKey.key;
  const keyed = await api(read + '?key=' + key, 'GET', undefined, 200, {});
  const rotated = (await api(keyPath, 'PUT', { regenerate: true })).shareKey.key;
  assert.notEqual(rotated, key);
  assert.equal((await fetch(keyed.contentBase + 'doc.xml')).status, 403);
  await api(read + '?key=' + key, 'GET', undefined, 403, {});
  await api(keyPath, 'DELETE');
  await api(read + '?key=' + rotated, 'GET', undefined, 403, {});
  await api(path + '/versions', 'POST', { ...version, visibility: 'public' });
  assert.equal((await api(read, 'GET', undefined, 200, {})).access, 'public');
  assert.equal((await api(read + '?snapshot=v1')).version, 1);
  await api(path, 'DELETE', undefined, 409);
  const other = 'E'.repeat(21);
  await api('/api/artifacts', 'POST', { id: other, type: 'document' });
  await api('/api/artifacts/' + other + '/versions', 'POST', version);
  await db.prepare('UPDATE blobs SET created=1').run();
  await db.prepare("UPDATE artifacts SET expiresAt='2000' WHERE id=?").bind(other).run();
  await scheduled();
  await api('/api/a/' + other, 'GET', undefined, 404);
  assert.ok(existsSync(stored));
  await api(path + '?public=1', 'DELETE');
  await api(read, 'GET', undefined, 404);
  await scheduled();
  assert.ok(!existsSync(stored));
  for (const table of ['versions', 'files', 'comments', 'garbage', 'blobs'])
    assert.equal(await db.prepare('SELECT count(*) n FROM ' + table).first('n'), 0);
});

// Node fetch supplies its own Host. Use a real HTTP connection with Caddy's headers.
function proxy(origin, domain, route, headers = {}, data) {
  return new Promise((resolve, reject) => {
    const req = request(
      origin + route,
      {
        method: data ? 'POST' : 'GET',
        headers: { Host: new URL(domain).host, 'X-Forwarded-Proto': 'https', ...headers },
      },
      (res) => {
        const chunks = [];
        res.on('data', (b) => chunks.push(b));
        res.on('error', reject);
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString();
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body,
            json: () => JSON.parse(body),
          });
        });
      },
    );
    req.on('error', reject);
    req.end(JSON.stringify(data));
  });
}
test('Caddy TLS makes cookies secure and isolates API, content grants and health', async (t) => {
  const { origin, token, headers } = await setup(t, { TRUST_PROXY: '1', CONTENT_ORIGIN: content });
  const health = await fetch(origin + '/healthz');
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });
  const login = await proxy(origin, app, '/api/login', { Origin: app }, { token });
  assert.equal(login.status, 200);
  const cookie = login.headers['set-cookie'][0];
  assert.match(cookie, /; Secure/i);
  const session = { Cookie: cookie.split(';')[0] };
  assert.equal((await proxy(origin, app, '/api/me', session)).status, 200);
  assert.equal(
    (await proxy(origin, app, '/api/logout', { ...session, Origin: content }, {})).status,
    403,
  );
  for (const route of ['/', '/api/me', '/api/artifacts', '/healthz'])
    assert.equal((await proxy(origin, content, route, headers)).status, 404);
  const created = await proxy(
    origin,
    app,
    '/api/artifacts',
    { ...session, Origin: app },
    { type: 'document', id },
  );
  assert.equal(created.json().url, app + '/a/' + id);
  const viewerPage = await proxy(origin, app, '/a/' + id, session);
  assert.equal(viewerPage.status, 200);
  assert.match(viewerPage.headers['content-security-policy'], /wss:\/\/deck\.example\.com/);
  const data = '<doc>hello</doc>',
    h = hash(data);
  const htmlData = '<!doctype html><html><body><p>hi</p></body></html>',
    htmlH = hash(htmlData);
  assert.equal(
    (await fetch(origin + path + '/blobs/' + h, { method: 'PUT', headers, body: data })).status,
    200,
  );
  assert.equal(
    (await fetch(origin + path + '/blobs/' + htmlH, { method: 'PUT', headers, body: htmlData }))
      .status,
    200,
  );
  const published = await proxy(origin, app, path + '/versions', headers, {
    files: [
      { path: 'doc.xml', hash: h },
      { path: 'index.html', hash: htmlH },
    ],
  });
  assert.equal(published.status, 200);
  const base = (await proxy(origin, app, read, session)).json().contentBase;
  assert.equal(new URL(base).origin, content);
  const route = new URL(base + 'doc.xml').pathname;
  assert.equal((await proxy(origin, app, route)).status, 404);
  const file = await proxy(origin, content, route);
  assert.equal(file.body, data);
  assert.match(file.headers['content-security-policy'], /sandbox/);
  const htmlRoute = new URL(base + 'index.html').pathname;
  assert.equal((await proxy(origin, content, htmlRoute)).body, htmlData);
  const bridgedHtml = await proxy(origin, content, htmlRoute + '?bridge=1');
  assert.match(bridgedHtml.body, /__adeck_cloud_bridge/);
  assert.match(bridgedHtml.headers['content-security-policy'], /sandbox allow-scripts/);
  assert.equal(
    (await proxy(origin, app, '/api/logout', { ...session, Origin: app }, {})).status,
    200,
  );
  assert.equal((await proxy(origin, app, '/api/me', session)).status, 401);
});

test(
  'Node Relay checks the same proxy origin, owner and artifact before upgrading',
  { timeout: 10000 },
  async (t) => {
    const { origin, token, headers } = await setup(t, {
      TRUST_PROXY: '1',
      CONTENT_ORIGIN: content,
    });
    const forwarded = { Host: new URL(app).host, 'X-Forwarded-Proto': 'https', Origin: app };
    const login = await proxy(origin, app, '/api/login', { Origin: app }, { token });
    const session = { Cookie: login.headers['set-cookie'][0].split(';')[0] };
    const socket = (route, auth) =>
      new WebSocket(origin.replace('http:', 'ws:') + '/api/relay/' + route, {
        headers: { ...forwarded, ...auth },
      });
    async function denied(route, auth, status) {
      const ws = socket(route, auth);
      await assert.rejects(once(ws, 'open'), new RegExp('Unexpected server response: ' + status));
    }
    await denied('host', {}, 401);
    await denied('host', { ...session, Origin: content }, 403);
    await denied('host', { ...headers, Host: new URL(content).host }, 404);
    await denied('a/' + id, headers, 404);
    await proxy(origin, app, '/api/artifacts', headers, { id, type: 'document' });
    async function connect(route, auth) {
      const ws = socket(route, auth);
      t.after(() => ws.terminate());
      const messages = on(ws, 'message');
      await once(ws, 'open');
      return {
        send: (frame) => ws.send(typeof frame === 'string' ? frame : JSON.stringify(frame)),
        close: () => ws.close(),
        next: async () => {
          const [bytes] = (await messages.next()).value;
          return bytes.toString() === 'pong' ? 'pong' : JSON.parse(bytes);
        },
      };
    }
    const viewer = await connect('a/' + id + '?reject=close', session);
    assert.equal((await viewer.next()).online, false);
    const frame = { t: 'request', rid: 1, body: { op: 'meta' } };
    viewer.send(frame);
    assert.deepEqual(await viewer.next(), { t: 'error', rid: 1, error: 'offline' });
    const hub = await connect('host', headers);
    hub.send({
      t: 'hello',
      ids: [id],
      version: '2.3.18',
      documentFormat: 1,
      local: { hostId: 'hub' },
    });
    assert.deepEqual(await hub.next(), { t: 'watch', ids: [id] });
    assert.deepEqual(await viewer.next(), {
      t: 'presence',
      online: true,
      daemon: true,
      version: '2.3.18',
      documentFormat: 1,
      machine: 'hub',
    });
    viewer.send('ping');
    assert.equal(await viewer.next(), 'pong');
    viewer.send({ ...frame, conn: 'invalid' });
    const incoming = await hub.next();
    assert.notEqual(incoming.conn, 'invalid');
    assert.deepEqual(incoming, { ...frame, id, conn: incoming.conn });
    hub.send({ t: 'reply', conn: incoming.conn, rid: 1, body: { ok: true } });
    assert.deepEqual(await viewer.next(), { t: 'reply', rid: 1, body: { ok: true } });
    hub.send({ t: 'event', id, body: { type: 'change' } });
    assert.deepEqual(await viewer.next(), { t: 'event', body: { type: 'change' } });
    hub.close();
    assert.equal((await viewer.next()).online, false);
  },
);

test('Node migrations survive restart and failed batches roll back prior statements', async (t) => {
  const { start } = await import('../dist/node/server.cjs');
  const dir = mkdtempSync('/tmp/adeck-restart-');
  const config = {
    DATA_DIR: dir,
    PORT: '0',
    HOST: '127.0.0.1',
    AUTH_TOKEN: 'test',
    CONTENT_SIGNING_KEY: 'test-key',
  };
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  await assert.rejects(start({ ...config, AUTH_TOKEN: '' }), /AUTH_TOKEN/);
  await assert.rejects(start({ ...config, CONTENT_SIGNING_KEY: '' }), /CONTENT_SIGNING_KEY/);
  const first = await start(config);
  try {
    const { db } = first;
    assert.equal(await db.prepare('PRAGMA journal_mode').first('journal_mode'), 'wal');
    assert.equal(await db.prepare('PRAGMA foreign_keys').first('foreign_keys'), 1);
    assert.equal(await db.prepare('PRAGMA busy_timeout').first('timeout'), 5000);
    await db.prepare("INSERT INTO blobs VALUES('abc',1)").run();
    await db
      .prepare(
        "INSERT INTO artifacts(id,space,type,visibility,updatedAt,epoch) VALUES('a','personal','html','private','now','epoch')",
      )
      .run();
    const version = db.prepare("INSERT INTO versions VALUES('a',1,'now','abc','{}')");
    await version.run();
    await assert.rejects(
      db.batch([db.prepare('UPDATE blobs SET created=2'), version]),
      /UNIQUE constraint failed: versions/,
    );
  } finally {
    await first.close();
  }
  const second = await start(config);
  try {
    assert.equal(await second.db.prepare('SELECT created FROM blobs').first('created'), 1);
    assert.equal(await second.db.prepare('SELECT count(*) n FROM spaces').first('n'), 1);
  } finally {
    await second.close();
  }
});

test('Node ignores untrusted forwarding and supports explicitly pinned origins', async (t) => {
  const plain = await setup(t);
  const login = await proxy(plain.origin, app, '/api/login', {}, { token: plain.token });
  assert.doesNotMatch(login.headers['set-cookie'][0], /; Secure/i);
  const fixed = await setup(t, { PUBLIC_ORIGIN: app, CONTENT_ORIGIN: content });
  const created = await proxy(
    fixed.origin,
    app,
    '/api/artifacts',
    { ...fixed.headers, 'X-Forwarded-Proto': 'http' },
    { id, type: 'html' },
  );
  assert.equal(created.json().url, app + '/a/' + id);
  assert.equal(
    (
      await proxy(fixed.origin, content, '/api/me', {
        ...fixed.headers,
        'X-Forwarded-Proto': 'http',
      })
    ).status,
    404,
  );
  assert.equal(
    (await proxy(fixed.origin, 'https://unknown.invalid', '/api/me', fixed.headers)).status,
    400,
  );
  assert.equal((await fetch(fixed.origin + '/healthz')).status, 200);
});
