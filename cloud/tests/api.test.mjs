import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { runtime } from './runtime.mjs';

const id = 'a'.repeat(21),
  target = 'b'.repeat(21),
  path = '/api/artifacts/' + id,
  read = '/api/a/' + id;
const xml = '<doc><h1>Test</h1></doc>';
const digest = (value) => createHash('sha256').update(value).digest('hex');
const hash = digest(xml);
const version = {
  title: 'Test',
  sourceHash: hash,
  payload: { state: { root: { children: [{ type: 'ref', to: target }] } }, comments: { threads: [] } },
  files: [{ path: 'doc.xml', hash }],
};
async function setup(t, env = {}) {
  const { mf, db, origin, headers, token } = await runtime(false, env);
  t.after(() => mf.dispose());
  async function request(path, method = 'GET', body, auth = headers, status = 200) {
    const res = await fetch(origin + path, {
      method,
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
    const data = await res.json();
    assert.equal(res.status, status, JSON.stringify(data));
    return data;
  }
  async function publish() {
    await request('/api/artifacts', 'POST', { type: 'document', id, slug: 'test', live: true });
    await request(path + '/blobs/' + hash, 'PUT', xml);
    return request(path + '/versions', 'POST', version);
  }
  return { request, publish, db, token, origin, headers, mf };
}

test('Worker without an owner secret stays private even with a non-opt-in flag', async (t) => {
  for (const env of [{}, { DISABLE_AUTH: 'true' }]) {
    const { request } = await setup(t, { AUTH_TOKEN: '', ...env });
    await request('/api/me', 'GET', undefined, {}, 401);
    await request('/api/account/artifacts', 'GET', undefined, { Authorization: 'Bearer ok' }, 401);
    await request('/api/artifacts', 'POST', { type: 'document', id }, {}, 401);
  }
});

test('bearer, session cookies, browser origin check, logout and one-time PKCE exchange', async (t) => {
  const { request, origin, token, db } = await setup(t);
  await request('/api/me', 'GET', undefined, {}, 401);
  await request('/api/me', 'GET', undefined, { Authorization: 'Bearer wrong' }, 401);
  const login = await fetch(origin + '/api/login', { method: 'POST', body: JSON.stringify({ token }) });
  const cookie = login.headers.get('set-cookie');
  assert.match(cookie, /httponly/i);
  assert.match(cookie, /SameSite=Strict/i);
  const session = { Cookie: cookie.split(';')[0] };
  assert.equal((await request('/api/me', 'GET', undefined, session)).login, 'owner');
  await request('/api/logout', 'POST', undefined, { ...session, Origin: 'https://other.invalid' }, 403);
  const verifier = 'x'.repeat(43),
    challenge = createHash('sha256').update(verifier).digest('base64url');
  const auth = await fetch(origin + '/auth/app?state=test&challenge=' + challenge, {
    headers: session,
    redirect: 'manual',
  });
  const callback = new URL(auth.headers.get('location'), origin);
  const code = callback.searchParams.get('code');
  assert.equal(callback.searchParams.get('state'), 'test');
  const result = await request('/auth/app/token', 'POST', { code, verifier }, {});
  await request('/auth/app/token', 'POST', { code, verifier }, {}, 403);
  const app = { Authorization: 'Bearer ' + result.token };
  await request('/api/me', 'GET', undefined, app);
  await request('/api/logout', 'POST', undefined, app);
  await request('/api/me', 'GET', undefined, app, 401);
  await request('/api/logout', 'POST', undefined, session);
  await request('/api/me', 'GET', undefined, session, 401);
  assert.equal((await db.prepare('SELECT COUNT(*) n FROM tokens').first()).n, 0);
  await request('/api/relay/host', 'GET', undefined, undefined, 503);
});
test('manifest negotiation, contents, visibility, versions, references, expiry and deletion', async (t) => {
  const { request, origin, db, mf } = await setup(t);
  await request('/api/artifacts', 'POST', { type: 'document', id, slug: 'test', live: true }, {}, 401);
  await request('/api/artifacts', 'POST', { type: 'document', id, slug: 'test', live: true });
  await request(read + '?semantic=1', 'GET', undefined, undefined, 409);
  const missing = await request(path + '/versions', 'POST', version, undefined, 409);
  assert.deepEqual(missing.missing, [hash]);
  await request(path + '/blobs/' + hash, 'PUT', 'bad', undefined, 400);
  await request(path + '/blobs/' + hash, 'PUT', xml);
  assert.equal(await (await (await mf.getR2Bucket('BLOBS')).get(hash)).text(), xml);
  await request(
    path + '/versions',
    'POST',
    { ...version, files: [{ path: '../x', hash }] },
    undefined,
    400,
  );
  const first = await request(path + '/versions', 'POST', { ...version, expiresInDays: 1 });
  assert.equal(first.version, 1);
  assert.ok(first.expiresAt);
  await request(read, 'GET', undefined, {}, 403);
  await request(read + '/ref', 'GET', undefined, {}, 403);
  await request(read + '/comments', 'GET', undefined, {}, 403);
  await request(path + '/share-key', 'PUT', { expires: '1d' }, {}, 401);
  const { shareKey } = await request(path + '/share-key', 'PUT', { expires: '1d' });
  const shared = await request(read + '?key=' + shareKey.key, 'GET', undefined, {});
  assert.equal(shared.owner, false);
  assert.deepEqual(shared.refs, [target]);
  assert.equal(shared.shareKey, undefined);
  const url = shared.contentBase + 'doc.xml';
  assert.equal(await (await fetch(url)).text(), xml);
  assert.equal((await fetch(url.replace(/\/[a-f0-9]{64}\//, '/' + '0'.repeat(64) + '/'))).status, 403);
  assert.equal((await fetch(url.replace(/\/\d{13}\//, '/1/'))).status, 403);
  assert.equal((await fetch(shared.contentBase + 'another.xml')).status, 404);
  await request(path + '/share-key', 'PUT', { regenerate: true });
  assert.equal((await fetch(url)).status, 403);
  await request(read + '?key=' + shareKey.key, 'GET', undefined, {}, 403);
  await db.prepare("UPDATE share_keys SET expiresAt='2000',key='old'").run();
  await request(read + '?key=old', 'GET', undefined, {}, 410);
  await request(path + '/share-key', 'DELETE');
  const publicItem = await request(path + '/versions', 'POST', {
    ...version,
    visibility: 'public',
    expiresAt: null,
  });
  assert.equal(publicItem.expiresAt, null);
  await request(
    path + '/versions',
    'POST',
    { ...version, sourceHash: 'new', baseSourceHash: 'stale' },
    undefined,
    409,
  );
  const detail = await request(read + '?semantic=1&detail=1', 'GET', undefined, {});
  assert.equal(detail.content, xml);
  assert.equal(detail.schema, 'ryugi.cloud-read/v1');
  assert.equal(detail.version, 2);
  assert.equal((await request(read + '/ref', 'GET', undefined, {})).status, 'ok');
  const list = await request('/api/artifacts?semantic=1&type=document');
  assert.equal(list.schema, 'ryugi.cloud-list/v1');
  assert.equal(list.artifacts[0].url, origin + '/a/' + id);
  await request(path, 'DELETE', undefined, {}, 401);
  await request(path, 'DELETE', undefined, undefined, 409);
  await request(path + '?public=1', 'DELETE');
  await request(read, 'GET', undefined, {}, 404);
  assert.equal((await fetch(detail.contentBase + 'doc.xml')).status, 404);
  for (const table of ['versions', 'files', 'refs', 'share_keys'])
    assert.equal(await db.prepare('SELECT COUNT(*) FROM ' + table).first('COUNT(*)'), 0);
});
test('Swift-compatible library, typed comments and replies', async (t) => {
  const { request, publish, origin, token } = await setup(t);
  await publish();
  const item = await request(read);
  assert.equal(item.type, 'document');
  assert.equal(item.owner, true);
  assert.equal(item.published, true);
  assert.equal(item.access, 'owner');
  assert.ok(Date.parse(item.updatedAt));
  assert.equal((await request('/api/account/spaces')).spaces[0].kind, 'personal');
  const comments = read + '/comments';
  const { id: threadId } = await request(comments, 'POST', {
    op: 'create',
    anchor: { blockId: 'one' },
    text: 'Hi',
  });
  const { id: message } = await request(comments, 'POST', { op: 'reply', threadId, text: 'Hello' });
  await request(comments + '/' + threadId + '/' + message, 'DELETE');
  await request(comments, 'POST', { op: 'answer', ask: 'one', choice: ['yes'], answer: null });
  const page = await request(comments);
  assert.equal(page.threads[0].messages[1].deleted, true);
  assert.equal(page.threads[1].anchor.ask, 'one');
  assert.equal(page.canComment, true);
  if (process.env.SWIFT_CONTRACT) await promisify(execFile)('./dist/contract', [origin, token]);
});
test('separate content host serves only signed files and the UI uses sandboxed frames', async (t) => {
  const { request, publish, origin, mf } = await setup(t, { CONTENT_ORIGIN: 'https://files.invalid' });
  await publish();
  const item = await request(read);
  const url = item.contentBase + 'doc.xml';
  assert.match(url, /^https:\/\/files\.invalid\//);
  const file = await mf.dispatchFetch(url);
  assert.equal(await file.text(), xml);
  assert.match(file.headers.get('content-security-policy'), /sandbox allow-scripts/);
  // Non-HTML files ignore ?bridge=1
  const xmlBridge = await mf.dispatchFetch(url + '?bridge=1');
  assert.equal(await xmlBridge.text(), xml);
  assert.equal((await mf.dispatchFetch('https://files.invalid/api/me')).status, 404);
  assert.equal((await fetch(origin + new URL(url).pathname)).status, 404);
  const wsOrigin = origin.replace(/^http/, 'ws');
  for (const route of ['/', '/a/' + id]) {
    const res = await fetch(origin + route);
    const html = await res.text();
    assert.match(html, /sandbox/);
    assert.match(html, /stage-shell/);
    assert.match(html, /hud-reopen/);
    assert.match(html, /drag-shield/);
    assert.match(html, /\[hidden\]\s*\{\s*display:\s*none\s*!important;/);
    assert.doesNotMatch(html, /height:\s*72vh/);
    const csp = res.headers.get('content-security-policy');
    assert.ok(csp.includes('nonce-'));
    assert.ok(csp.includes(wsOrigin));
    assert.ok(!html.includes('NONCE'));
    const script = html.split('type="module">')[1].split('</script>')[0];
    new Function('return (async()=>{' + script + '})()');
  }
});
test('HTML content bridge injects only when requested and HTML comment anchors round-trip', async (t) => {
  const { request, origin, mf } = await setup(t, { CONTENT_ORIGIN: 'https://files.invalid' });
  const htmlDoc = '<!doctype html><html><body><h1>Demo</h1><p>Body text</p></body></html>';
  const htmlHash = digest(htmlDoc);
  const htmlId = 'h'.repeat(21);
  await request('/api/artifacts', 'POST', { type: 'html', id: htmlId, slug: 'demo' });
  await request('/api/artifacts/' + htmlId + '/blobs/' + htmlHash, 'PUT', htmlDoc);
  await request('/api/artifacts/' + htmlId + '/versions', 'POST', {
    title: 'Demo HTML',
    files: [{ path: 'index.html', hash: htmlHash }],
  });
  const item = await request('/api/a/' + htmlId);
  const rawUrl = item.contentBase + 'index.html';
  const rawRes = await mf.dispatchFetch(rawUrl);
  assert.equal(await rawRes.text(), htmlDoc);
  const bridgedRes = await mf.dispatchFetch(rawUrl + '?bridge=1');
  const bridged = await bridgedRes.text();
  assert.match(bridgedRes.headers.get('content-security-policy'), /sandbox allow-scripts/);
  assert.match(bridged, /<script id="__adeck_cloud_bridge">/);
  assert.ok(bridged.includes('artideck-cloud:selection'));
  assert.ok(bridged.includes('artideck-cloud:picked'));
  assert.ok(bridged.indexOf('__adeck_cloud_bridge') < bridged.lastIndexOf('</body>'));
  const bridgeScript = bridged
    .split('<script id="__adeck_cloud_bridge">')[1]
    .split('</script>')[0];
  new Function(bridgeScript);

  const commentsUrl = '/api/a/' + htmlId + '/comments';
  const { threadId } = await request(commentsUrl, 'POST', {
    op: 'create',
    anchor: {
      route: '/index.html',
      viewport: { w: 1280, h: 800 },
      kind: 'element',
      selector: 'h1',
      tag: 'h1',
      text: 'Demo',
      quote: 'Demo',
      rect: { x: 10, y: 12, w: 120, h: 32 },
    },
    text: 'Tighten heading spacing',
  });
  const { id: replyId } = await request(commentsUrl, 'POST', {
    op: 'reply',
    threadId,
    text: 'Done',
  });
  await request(commentsUrl + '/' + threadId + '/' + replyId, 'DELETE');
  const page = await request(commentsUrl);
  assert.equal(page.canComment, true);
  assert.equal(page.canRemove, true);
  assert.equal(page.threads.length, 1);
  assert.equal(page.threads[0].anchor.selector, 'h1');
  assert.equal(page.threads[0].messages[0].text, 'Tighten heading spacing');
  assert.equal(page.threads[0].messages[1].deleted, true);
});
test('scheduled retention keeps shared bytes until the final reference disappears', async (t) => {
  const { db, request, publish, mf } = await setup(t);
  await publish();
  await request('/api/artifacts', 'POST', { type: 'document', id: target, slug: 'other' });
  await request('/api/artifacts/' + target + '/versions', 'POST', version);
  await db.exec('UPDATE blobs SET created=1');
  await db.prepare("UPDATE artifacts SET expiresAt='2000' WHERE id=?").bind(id).run();
  await request(read, 'GET', undefined, undefined, 410);
  const worker = await mf.getWorker();
  const bucket = await mf.getR2Bucket('BLOBS');
  await worker.scheduled();
  assert.ok(await bucket.head(hash));
  await request(read, 'GET', undefined, undefined, 404);
  await request('/api/artifacts/' + target, 'DELETE');
  await worker.scheduled();
  assert.equal(await bucket.head(hash), null);
});
test('pagination, module filters, team transfer, expired key renewal and historical access', async (t) => {
  const { db, request, publish } = await setup(t);
  await publish();
  await request('/api/artifacts', 'POST', {
    id: target,
    type: 'html',
    project: 'example',
    slug: 'example',
    modules: ['ui'],
  });
  const first = await request('/api/artifacts?limit=1');
  const second = await request(
    '/api/artifacts?limit=1&cursor=' + encodeURIComponent(first.page.nextCursor),
  );
  assert.equal(first.page.total, 2);
  assert.notEqual(first.artifacts[0].id, second.artifacts[0].id);
  assert.equal(second.page.nextCursor, null);
  assert.equal((await request('/api/artifacts?module=ui')).artifacts[0].id, target);
  await db.exec("INSERT INTO spaces VALUES('team-id','team','team','My team','team')");
  assert.equal(
    (await request('/api/projects/transfer', 'POST', { space: 'team-id', project: 'example' })).moved,
    1,
  );
  assert.equal((await request('/api/account/artifacts?space=team-id')).artifacts[0].id, target);
  const keyPath = path + '/share-key';
  const oldKey = (await request(keyPath, 'PUT', {})).shareKey.key;
  await db.exec("UPDATE share_keys SET expiresAt='2000'");
  const nextKey = (await request(keyPath, 'PUT', {})).shareKey.key;
  assert.notEqual(oldKey, nextKey);
  await request(path + '/versions', 'POST', { ...version, visibility: 'public' });
  assert.equal((await request(keyPath)).shareKey, null);
  await request(read + '?snapshot=v1', 'GET', undefined, {}, 401);
  await request(read + '?snapshot=v1');
});
