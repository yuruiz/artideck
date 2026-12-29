import type { Hono } from 'hono';
import { type App, type C, authDisabled, contentOrigin, origin, random } from './core';
import shell from './library.html';

export function web(app: Hono<App>) {
  function page(c: C) {
    const nonce = random();
    const wsOrigin = origin(c).replace(/^http/, 'ws');
    c.header(
      'Content-Security-Policy',
      `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; frame-src ${contentOrigin(c)}; connect-src 'self' ${wsOrigin} ${contentOrigin(c)}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
    );
    return c.html(
      shell.replaceAll('NONCE', nonce).replace('AUTH_DISABLED', String(authDisabled(c))),
    );
  }
  app.get('/', page);
  app.get('/a/:id', page);
  app.get('/a/:id/:page', page);
}
