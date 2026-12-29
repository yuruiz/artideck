import { randomUUID } from 'node:crypto';
import { mkdir, open, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';

export class FileBucket {
  constructor(private readonly dir: string) {}

  private path(hash: string) {
    if (!/^[0-9a-f]{64}$/.test(hash)) throw Error('Invalid blob hash');
    return join(this.dir, 'blobs', hash.slice(0, 2), hash);
  }

  async put(hash: string, data: string | ArrayBuffer) {
    const target = this.path(hash);
    await mkdir(dirname(target), { recursive: true });
    const temp = target + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(temp, typeof data === 'string' ? data : new Uint8Array(data), {
        flag: 'wx',
        mode: 0o600,
        flush: true,
      });
      await rename(temp, target);
    } finally {
      await rm(temp, { force: true });
    }
  }

  async get(hash: string) {
    try {
      const file = await open(this.path(hash), 'r');
      const body = Readable.toWeb(file.createReadStream(), {
        strategy: { highWaterMark: 1 },
      }) as unknown as ReadableStream<Uint8Array>;
      const text = () => new Response(body).text();
      return { body, text, json: async <T>() => JSON.parse(await text()) as T };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  async delete(keys: string | string[]) {
    for (const hash of typeof keys === 'string' ? [keys] : keys)
      await rm(this.path(hash), { force: true });
  }
}
