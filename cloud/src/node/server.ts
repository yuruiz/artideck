import { timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { TransformStream } from 'node:stream/web';
import { pipeline } from 'node:stream/promises';
import type { Env } from '../core';
import worker from '../index';
import { SQLite } from './d1-sqlite';
import { FileBucket } from './r2-fs';
import { NodeRelay, reject } from './relay-node';

// The routes buffer JSON and individual uploads. Bound chunked bodies too.
const maxBody = 100 * 1024 * 1024;

function configured(value?: string) {
  if (!value) return;
  const url = new URL(value);
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  )
    throw Error('Expected an HTTP(S) origin');
  return url;
}

function requestFactory(config: NodeJS.ProcessEnv, content?: URL) {
  const app = configured(config.PUBLIC_ORIGIN);
  if (app && app.hostname === content?.hostname)
    throw Error('Content requires a separate hostname');
  const trust = config.TRUST_PROXY === '1';

  return (req: IncomingMessage) => {
    const host = req.headers.host?.toLowerCase(),
      path = req.url;
    if (!host || !/^(?:[a-z0-9._-]+|\[[a-f0-9:]+\])(?::\d+)?$/.test(host) || !path?.startsWith('/'))
      throw Error('Invalid request target');
    const proto = trust ? (req.headers['x-forwarded-proto'] ?? 'http') : 'http';
    if (proto !== 'http' && proto !== 'https') throw Error('Invalid forwarded protocol');
    // Match the configured authority independently of the transport scheme.
    // A content host must never fall through to the app on an HTTP connection.
    const external = new URL(proto + '://' + host);
    const match = [app, content].find(
      (url) => url && new URL(url.protocol + '//' + host).host === url.host,
    );
    const probe = req.method === 'GET' && path === '/healthz' && external.hostname === '127.0.0.1';
    if (!match && !probe && (app || external.hostname === content?.hostname))
      throw Error('Unknown host');
    const url = (match ?? external).origin + path;
    const headers = new Headers();
    for (let i = 0; i < req.rawHeaders.length; i += 2)
      headers.append(req.rawHeaders[i], req.rawHeaders[i + 1]);
    const init: RequestInit & { duplex?: string } = { method: req.method, headers };
    let remaining = maxBody;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const body = Readable.toWeb(req, { strategy: { highWaterMark: 1 } }).pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            remaining -= chunk.byteLength;
            if (remaining < 0) controller.error(new Error('Request body too large'));
            else controller.enqueue(chunk);
          },
        }),
        { preventCancel: true },
      );
      init.body = body as unknown as ReadableStream<Uint8Array>;
      init.duplex = 'half';
    }
    return { input: new Request(url, init), exceeded: () => remaining < 0 };
  };
}

async function respond(res: ServerResponse, response: Response) {
  res.statusCode = response.status;
  for (const [key, value] of response.headers) if (key !== 'set-cookie') res.setHeader(key, value);
  const cookies = response.headers.getSetCookie();
  if (cookies.length) res.setHeader('set-cookie', cookies);
  if (response.body) await pipeline(response.body, res);
  else res.end();
}

export async function start(config: NodeJS.ProcessEnv) {
  const {
    HOST = '0.0.0.0',
    PORT = '8787',
    DATA_DIR = '/data',
    AUTH_TOKEN,
    DISABLE_AUTH,
    CONTENT_SIGNING_KEY,
  } = config;
  if (DISABLE_AUTH === '1') {
    if (!CONTENT_SIGNING_KEY?.trim()) throw Error('CONTENT_SIGNING_KEY is required');
  } else if (!AUTH_TOKEN?.trim() || !CONTENT_SIGNING_KEY?.trim()) {
    throw Error('Both AUTH_TOKEN and CONTENT_SIGNING_KEY are required');
  }
  if (!/^\d+$/.test(PORT) || Number(PORT) > 65535) throw Error('Invalid PORT');
  const content = configured(config.CONTENT_ORIGIN);
  const request = requestFactory(config, content);
  mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  const db = new SQLite(DATA_DIR);
  const relay = new NodeRelay();
  const env: Env = {
    DB: db,
    BLOBS: new FileBucket(DATA_DIR),
    AUTH_TOKEN,
    DISABLE_AUTH,
    CONTENT_SIGNING_KEY,
    CONTENT_ORIGIN: content?.origin,
    timingSafeEqual,
    RELAY: { getByName: () => ({ fetch: async () => new Response(null, { status: 426 }) }) },
  };
  const server = createServer(async (req, res) => {
    if (Number(req.headers['content-length']) > maxBody) {
      res.writeHead(413, { Connection: 'close' }).end();
      return;
    }
    let parsed;
    try {
      parsed = request(req);
    } catch {
      res.writeHead(400).end();
      return;
    }
    const { input, exceeded } = parsed;
    try {
      if (
        req.method === 'GET' &&
        req.url === '/healthz' &&
        new URL(input.url).origin !== env.CONTENT_ORIGIN
      ) {
        await respond(
          res,
          Response.json({ ok: true }, { headers: { 'Cache-Control': 'no-store' } }),
        );
        return;
      }
      const result = await worker.fetch(input, env);
      if (exceeded()) res.writeHead(413, { Connection: 'close' }).end();
      else await respond(res, result);
    } catch {
      if (res.headersSent) res.destroy();
      else res.writeHead(500).end();
    }
  });
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    let input;
    try {
      input = request(req).input;
    } catch {
      return reject(socket, 400);
    }
    relay.upgrade(req, socket, head, input, env).catch(() => socket.destroy());
  });
  try {
    server.listen(Number(PORT), HOST);
    await once(server, 'listening');
  } catch (error) {
    db.close();
    throw error;
  }
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Expected TCP listener');
  let job: Promise<void> | undefined;
  const scheduled = () =>
    (job ??= worker.scheduled(undefined, env).finally(() => {
      job = undefined;
    }));
  const timer = setInterval(() => {
    scheduled().catch((error) => console.error('Retention failed', error));
  }, 3600000);
  timer.unref();

  async function close() {
    clearInterval(timer);
    const stopped = new Promise<void>((resolve) => server.close(() => resolve()));
    relay.close();
    const deadline = setTimeout(() => {
      server.closeAllConnections();
      relay.terminate();
    }, 5000);
    deadline.unref();
    try {
      await Promise.all([stopped, job]);
    } finally {
      clearTimeout(deadline);
      db.close();
    }
  }
  return { port: address.port, db, scheduled, close };
}

if (require.main === module) {
  process.umask(0o077);
  start(process.env)
    .then(({ port, close }) => {
      console.log('Artideck listening on port', port);
      const stop = () => {
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
        close().catch((error) => {
          console.error(error);
          process.exitCode = 1;
        });
      };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    })
    .catch((error) => {
      console.error('Artideck startup failed:', error.message);
      process.exitCode = 1;
    });
}
