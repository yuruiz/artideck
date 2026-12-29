import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { once } from 'node:events';
import { runtime } from './runtime.mjs';

test(
  'hibernating relay watches only open IDs and scopes replies by connection',
  { timeout: 10000 },
  async (t) => {
    const { mf, origin, headers } = await runtime();
    const sockets = [];
    t.after(async () => {
      for (const ws of sockets) ws.terminate();
      await mf.dispose();
    });
    async function connect(path) {
      const ws = new WebSocket(origin.replace('http', 'ws') + '/api/relay/' + path, { headers });
      sockets.push(ws);
      const queue = [],
        readers = [];
      ws.on('message', (bytes) => {
        const data = bytes.toString() === 'pong' ? 'pong' : JSON.parse(bytes);
        if (readers.length) readers.shift()(data);
        else queue.push(data);
      });
      await once(ws, 'open');
      return {
        send: (f) => ws.send(typeof f === 'string' ? f : JSON.stringify(f)),
        next: async (type) => {
          for (;;) {
            const f = queue.shift() ?? (await new Promise((resolve) => readers.push(resolve)));
            if (!type || f.t === type) return f;
          }
        },
        close: () => ws.close(),
      };
    }
    const id = 'Z'.repeat(21);
    await fetch(origin + '/api/artifacts', {
      method: 'POST',
      headers,
      body: JSON.stringify({ id, type: 'document' }),
    });
    const first = await connect('a/' + id + '?reject=close');
    assert.equal((await first.next('presence')).online, false);
    const host = await connect('host?park=test');
    host.send({
      t: 'hello',
      ids: [id, ...Array.from({ length: 200 }, (_, n) => String(n).padStart(21, '0'))],
      version: '2.3.18',
      documentFormat: 1,
      local: { hostId: 'my-hub' },
    });
    assert.deepEqual((await host.next('watch')).ids, [id]);
    assert.equal((await first.next('presence')).machine, 'my-hub');
    const second = await connect('a/' + id);
    assert.equal((await second.next('presence')).online, true);
    first.send('ping');
    assert.equal(await first.next('presence').then((f) => f.online), true);
    assert.equal(await first.next(), 'pong');
    const request = { t: 'request', rid: 1, body: { op: 'meta' } };
    first.send({ ...request, id: 'other', conn: 'fake' });
    second.send(request);
    const a = await host.next('request'),
      b = await host.next('request');
    assert.equal(a.id, id);
    assert.notEqual(a.conn, 'fake');
    assert.notEqual(a.conn, b.conn);
    for (const frame of [b, a])
      host.send({ t: 'reply', conn: frame.conn, rid: 1, body: { ok: true, data: frame.conn } });
    const replies = await Promise.all([first.next('reply'), second.next('reply')]);
    assert.deepEqual(new Set(replies.map((x) => x.body.data)), new Set([a.conn, b.conn]));
    host.send({ t: 'event', id: 'other', body: { type: 'ignore' } });
    host.send({ t: 'event', id, body: { type: 'change' } });
    for (const viewer of [first, second]) assert.equal((await viewer.next('event')).body.type, 'change');
    host.close();
    assert.equal((await first.next('presence')).online, false);
  },
);
