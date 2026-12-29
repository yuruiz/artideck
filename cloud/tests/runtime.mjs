import { readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { randomUUID } from 'node:crypto';
export async function runtime(relay = true, extra = {}) {
  const config = JSON.parse(readFileSync(relay ? 'wrangler.relay.jsonc' : 'wrangler.jsonc'));
  const { outputFiles } = await build({
    entryPoints: [config.main],
    bundle: true,
    loader: { '.html': 'text' },
    write: false,
    format: 'esm',
    external: ['cloudflare:*'],
  });
  const token = randomUUID();
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      host: '127.0.0.1',
      port: 0,
      workers: [
        {
          name: 'cloud',
          modules: true,
          script: outputFiles[0].text,
          compatibilityDate: config.compatibility_date,
          d1Databases: ['DB'],
          r2Buckets: ['BLOBS'],
          bindings: { AUTH_TOKEN: token, CONTENT_SIGNING_KEY: randomUUID(), ...extra },
          durableObjects: relay ? { RELAY: { className: 'Relay', useSQLite: true } } : {},
        },
      ],
    }),
  );
  try {
    const origin = (await mf.ready).origin;
    const db = await mf.getD1Database('DB');
    await db.exec(
      readFileSync('migrations/0001_init.sql', 'utf8')
        .replace(/\s+/g, ' ')
        .replaceAll(';', ';\n')
        .trim(),
    );
    const headers = { Authorization: 'Bearer ' + token };
    return { mf, db, origin, token, headers };
  } catch (e) {
    await mf.dispose();
    throw e;
  }
}
