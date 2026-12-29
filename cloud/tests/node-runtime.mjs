import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { start } from '../dist/node/server.cjs';

export async function nodeRuntime(extra = {}) {
  const dir = mkdtempSync('/tmp/adeck-node-');
  const token = randomUUID();
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  try {
    const server = await start({
      HOST: '127.0.0.1',
      PORT: '0',
      DATA_DIR: dir,
      AUTH_TOKEN: token,
      CONTENT_SIGNING_KEY: randomUUID(),
      ...extra,
    });
    return {
      ...server,
      dir,
      token,
      headers: { Authorization: 'Bearer ' + token },
      origin: 'http://127.0.0.1:' + server.port,
      dispose: () => server.close().finally(cleanup),
    };
  } catch (err) {
    cleanup();
    throw err;
  }
}
