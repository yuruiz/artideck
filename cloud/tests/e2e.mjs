import { runtime } from './runtime.mjs';
import { execFile as exec } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { createServer } from 'node:net';
import { WebSocket } from 'ws';
import assert from 'node:assert/strict';

const cli = homedir() + '/.local/bin/adeck';
const backend = process.argv.includes('--node')
  ? await (await import('./node-runtime.mjs')).nodeRuntime()
  : await runtime(!process.argv.includes('--free'));
const { origin, token, headers } = backend;
const home = mkdtempSync('/tmp/adeck-e2e-'),
  cwd = home + '/project';
mkdirSync(cwd);
async function freePort() {
  const s = createServer();
  await new Promise((resolve) => s.listen(0, '127.0.0.1', resolve));
  const port = s.address().port;
  await new Promise((resolve) => s.close(resolve));
  return String(port);
}
const env = {
  HOME: home,
  PATH: process.env.PATH,
  TMPDIR: home,
  XDG_DATA_HOME: home + '/data',
  XDG_STATE_HOME: home + '/state',
  XDG_CONFIG_HOME: home + '/config',
  XDG_CACHE_HOME: home + '/cache',
  RYUGI_SERVER_HOME: home + '/server',
  RYUGI_CLOUD_ORIGIN: origin,
  ARTIDECK_TELEMETRY: '0',
  DO_NOT_TRACK: '1',
  RYUGI_NO_UPDATE_CHECK: '1',
  RYUGI_ARTIFACTS_PORTS: await freePort(),
  RYUGI_ARTIFACTS_BOARD_PORTS: await freePort(),
};
async function run(args, input) {
  console.log('adeck', args);
  const task = promisify(exec)(cli, args.split(' '), { cwd, env, timeout: 190000 });
  task.child.stdin.end(input);
  const { stdout } = await task;
  console.log(stdout.split('\n')[0].slice(0, 90));
  return stdout;
}
async function live(id, file) {
  const ws = new WebSocket(origin.replace('http', 'ws') + '/api/relay/a/' + id + '?reject=close', {
    headers,
  });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Relay timeout')), 12000);
      ws.on('error', reject);
      let pong = false,
        comment = false,
        event = false,
        update = false;
      ws.on('open', () => ws.send('ping'));
      ws.on('message', (data) => {
        const text = data.toString();
        console.log(text === 'pong' ? 'pong' : JSON.parse(text).t);
        if (text === 'pong') pong = true;
        else {
          const f = JSON.parse(text);
          if (f.t === 'reply' && f.rid === 2 && f.body.ok) comment = true;
          if (f.t === 'event' && f.body.type === 'doc-comments') event = true;
          if (f.t === 'event' && f.body.type === 'doc-update') update = true;
          if (f.t === 'presence' && f.online)
            ws.send(JSON.stringify({ t: 'request', rid: 1, body: { op: 'meta' } }));
          if (f.t === 'reply' && f.rid === 1 && f.body.ok && f.body.data.title === 'Cloud trial') {
            ws.send(JSON.stringify({ t: 'request', rid: 3, body: { op: 'state' } }));
          }
          if (f.t === 'reply' && f.rid === 3 && f.body.ok && f.body.data.snapshot) {
            writeFileSync(file, readFileSync(file, 'utf8').replace('Choose', 'Pick'));
            ws.send(
              JSON.stringify({
                t: 'request',
                rid: 2,
                body: {
                  op: 'comment',
                  comment: { op: 'create', blockId: '*', quote: '', text: 'test message' },
                },
              }),
            );
          }
        }
        if (pong && comment && event && update) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
  } finally {
    ws.terminate();
  }
}
try {
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  await run('publish --login --with-token', token + '\n');
  const start = await run(
    'start --port ' +
      env.RYUGI_ARTIFACTS_PORTS +
      ' --artifact document/probe --purpose design --discipline backend --no-guide',
  );
  assert.match(start, /2\.3\.18/);
  const file = cwd + '/.artideck/artifacts/document/probe/doc.xml';
  writeFileSync(
    file,
    '<doc><h1>Cloud trial</h1><p>Choose <ask id="mode"><option value="a">First</option><option value="b">Second</option></ask></p></doc>',
  );
  await run('check --artifact document/probe');
  const publish = 'publish --artifact document/probe ';
  const { id, url } = JSON.parse(await run(publish + '--private --json')).data;
  assert.equal(url, origin + '/a/' + id);
  if (!process.argv.includes('--free')) await live(id, file);
  const folder = cwd + '/.artideck/artifacts/document/probe/';
  mkdirSync(folder + 'pages');
  writeFileSync(folder + 'pages/extra.xml', '<doc><h1>Extra</h1><p>Second page</p></doc>');
  writeFileSync(
    folder + 'pages.json',
    JSON.stringify({
      version: 1,
      title: 'Many pages',
      home: 'index',
      tree: [{ page: 'index' }, { page: 'extra' }],
    }),
  );
  await run('check --artifact document/probe');
  await run(publish + '--private');
  const detail = await (await fetch(origin + '/api/a/' + id + '?page=extra', { headers })).json();
  assert.equal(detail.payload.page, 'extra');
  assert.equal(detail.payload.state.root.children[0].children[0].text, 'Extra');
  await run('config --auto-publish on --project');
  writeFileSync(file, readFileSync(file, 'utf8').replace('Cloud trial', 'Updated trial'));
  await run('check --artifact document/probe');
  const inspected = JSON.parse(await run('publish --list --artifact document/probe --json')).data;
  assert.equal(inspected.publication.autoPublish, true);
  await run('config --auto-publish off --project');
  const initialKey = JSON.parse(await run(publish + '--key --json')).data;
  assert.match(initialKey.url, /\?key=./);
  const keyed = JSON.parse(await run(publish + '--key --expires 1d --delete-after 5 --json')).data;
  assert.equal(keyed.url, initialKey.url);
  assert.equal((await fetch(keyed.url.replace('/a/', '/api/a/'))).status, 200);
  await run('publish --list --artifact document/probe');
  const rotated = JSON.parse(await run(publish + '--new-key --expires never --json')).data;
  assert.notEqual(rotated.url, keyed.url);
  assert.equal((await fetch(keyed.url.replace('/a/', '/api/a/'))).status, 403);
  await run(publish + '--revoke-key');
  assert.equal((await fetch(rotated.url.replace('/a/', '/api/a/'))).status, 403);
  assert.equal(
    JSON.parse(await run(publish + '--public --delete-after never --json')).data.visibility,
    'public',
  );
  await run('publish --list');
  const get = 'get ' + url + ' --cloud ';
  assert.match(await run(get + '--detail'), /<ask/);
  assert.equal((await run(get + '--source')).trim(), readFileSync(file, 'utf8').trim());
  await run(get + '--download --out saved');
  assert.deepEqual(readFileSync(cwd + '/saved/doc.xml'), readFileSync(file));
  await run(publish + '--unpublish --confirm-public');
  assert.equal((await fetch(origin + '/api/a/' + id)).status, 404);
  const again = JSON.parse(await run(publish + '--private --json')).data;
  await run('publish --delete ' + again.id);
  assert.equal((await fetch(origin + '/api/a/' + again.id)).status, 404);
  await run('publish --logout');
} finally {
  try {
    await run('stop');
  } finally {
    try {
      await (backend.mf ?? backend).dispose();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
}
