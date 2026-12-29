import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { ContentfulStatusCode } from 'hono/utils/http-status';

// Only the binding operations used by the routes. Workers supply these natively.
export interface Result<T> {
  results: T[];
  meta: { changes: number };
}
export interface Statement {
  bind(...values: unknown[]): Statement;
  first<T = Record<string, unknown>>(column?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<Result<T>>;
  run<T = Record<string, unknown>>(): Promise<Result<T>>;
}
export interface Env {
  DB: {
    prepare(query: string): Statement;
    batch<T = unknown>(statements: Statement[]): Promise<Result<T>[]>;
  };
  BLOBS: {
    get(key: string): Promise<Pick<R2ObjectBody, 'body' | 'text' | 'json'> | null>;
    put(key: string, data: ArrayBuffer | string): Promise<unknown>;
    delete(keys: string | string[]): Promise<void>;
  };
  AUTH_TOKEN?: string;
  DISABLE_AUTH?: string;
  CONTENT_SIGNING_KEY: string;
  CONTENT_ORIGIN?: string;
  RELAY?: { getByName(name: string): { fetch(request: Request): Promise<Response> } };
  timingSafeEqual?: (a: Uint8Array, b: Uint8Array) => boolean;
}
export interface App {
  Bindings: Env;
  Variables: { owner: boolean; digest: string; row: Row };
}
export type C = Context<App>;
export type Row = {
  id: string;
  space: string;
  type: string;
  project: string | null;
  slug: string | null;
  title: string | null;
  version: number | null;
  visibility: 'private' | 'public';
  updatedAt: string;
  expiresAt: string | null;
  epoch: string;
  sourceHash: string | null;
  modules: string;
  onProfile: number;
  key: string | null;
  keyExpiry: string | null;
};
export const iso = () => new Date().toISOString();
export const random = () => crypto.randomUUID().replaceAll('-', '');
export const address = /^(?:[a-zA-Z0-9_-]{21}|[a-f0-9]{32})$/;
export function fail(status: ContentfulStatusCode, error: string, code = 'request_error'): never {
  throw new HTTPException(status, { res: Response.json({ error, code }, { status }) });
}
export const sql = (c: C, query: string, ...args: unknown[]) =>
  c.env.DB.prepare(query).bind(...args);
export async function json(c: C) {
  const b = await c.req.json().catch(() => null);
  if (!b || typeof b !== 'object' || Array.isArray(b)) fail(400, 'Expected JSON object');
  return b as Record<string, any>;
}
export const encode = (s: string) => new TextEncoder().encode(s);
export function equalDigest(c: C, left: string, right: string) {
  const a = encode(left),
    b = encode(right);
  return c.env.timingSafeEqual ? c.env.timingSafeEqual(a, b) : crypto.subtle.timingSafeEqual(a, b);
}
export const hex = (b: ArrayBuffer) =>
  Array.from(new Uint8Array(b), (n) => n.toString(16).padStart(2, '0')).join('');
export const sha = async (value: string | ArrayBuffer) =>
  hex(await crypto.subtle.digest('SHA-256', typeof value === 'string' ? encode(value) : value));
export const origin = (c: C) => new URL(c.req.url).origin;
export const contentOrigin = (c: C) =>
  c.env.CONTENT_ORIGIN ? new URL(c.env.CONTENT_ORIGIN).origin : origin(c);
export const authDisabled = (c: C) => c.env.DISABLE_AUTH === '1';
export const owner = (c: C) => {
  if (!c.get('owner')) fail(401, 'Sign in required');
};
export const selectRows =
  'SELECT a.*,k.key,k.expiresAt AS keyExpiry FROM artifacts a LEFT JOIN share_keys k ON k.artifact=a.id';
export async function lookup(c: C, id: string) {
  const row = await sql(c, selectRows + ' WHERE a.id=?', id).first<Row>();
  if (!row) fail(404, 'Artifact not found');
  if (row.expiresAt && row.expiresAt <= iso()) fail(410, 'Artifact expired');
  return row;
}
export function access(c: C, row: Row) {
  if (c.get('owner')) return 'owner';
  if (row.visibility === 'public' && row.version) return 'public';
  if (row.key && row.key === c.req.query('key') && row.version) {
    if (row.keyExpiry && row.keyExpiry <= iso()) fail(410, 'Share key expired');
    return 'key';
  }
  fail(403, 'Private artifact');
}
export function info(c: C, a: Row) {
  const { epoch, key, keyExpiry, sourceHash, ...item } = a;
  const url = origin(c) + '/a/' + a.id;
  const shareKey = key ? { key, url: url + '?key=' + key, expiresAt: keyExpiry } : null;
  const keyed = !!key && (!keyExpiry || keyExpiry > iso());
  return {
    ...item,
    onProfile: !!item.onProfile,
    modules: JSON.parse(item.modules),
    url,
    published: a.version !== null,
    ...(c.get('owner') ? { keyed, shareKey, sourceHash } : {}),
  };
}
