import {
  type C,
  type Row,
  contentOrigin,
  encode,
  equalDigest,
  fail,
  hex,
  lookup,
  origin,
  sql,
} from './core';
import { getMimeType } from 'hono/utils/mime';

export const safePath = (path: string) =>
  typeof path === 'string' &&
  path.length <= 1024 &&
  !/[\\\x00-\x1f]/.test(path) &&
  path.split('/').every((x) => x && x !== '.' && x !== '..');
async function sign(c: C, row: Row, version: number, until: number) {
  if (!c.env.CONTENT_SIGNING_KEY) fail(503, 'Content signing unavailable');
  const key = await crypto.subtle.importKey(
    'raw',
    encode(c.env.CONTENT_SIGNING_KEY),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return hex(
    await crypto.subtle.sign('HMAC', key, encode([row.id, row.epoch, version, until].join('/'))),
  );
}
export async function grant(c: C, row: Row, version: number, scope: string) {
  const until = Math.min(
    Date.now() + 900000,
    scope === 'key' && row.keyExpiry ? Date.parse(row.keyExpiry) : Infinity,
  );
  return [
    contentOrigin(c),
    'content',
    row.id,
    version,
    until,
    await sign(c, row, version, until),
    '',
  ].join('/');
}
const HTML_BRIDGE = `(function(){if(window.parent===window)return;var pick=false,box=null,hadSel=false,selTimer=0;function vp(){return{w:Math.round(innerWidth||0),h:Math.round(innerHeight||0)}}function rect(r){return{x:Math.round(r.left),y:Math.round(r.top),w:Math.round(r.width),h:Math.round(r.height)}}function selOf(el){var parts=[],cur=el;while(cur&&cur.nodeType===1&&parts.length<4){var tag=cur.tagName.toLowerCase();if(cur.id){parts.unshift('#'+cur.id.replace(/[^a-zA-Z0-9_-]/g,''));break}var cls=(typeof cur.className==='string'?cur.className:'').trim().split(/\\s+/).filter(Boolean).slice(0,2).map(function(c){return'.'+c.replace(/[^a-zA-Z0-9_-]/g,'')}).join('');parts.unshift(tag+cls);cur=cur.parentElement}return parts.join(' > ')}function post(msg){try{window.parent.postMessage(msg,'*')}catch(e){}}function emitSel(){var s=getSelection&&getSelection();if(!s||s.isCollapsed||!s.rangeCount){if(hadSel){hadSel=false;post({type:'artideck-cloud:selection',text:''})}return}var text=String(s).trim().replace(/\\s+/g,' ').slice(0,500);if(!text){if(hadSel){hadSel=false;post({type:'artideck-cloud:selection',text:''})}return}hadSel=true;var range=s.getRangeAt(0),node=range.commonAncestorContainer,el=node.nodeType===1?node:node.parentElement;post({type:'artideck-cloud:selection',kind:'element',text:text,selector:el?selOf(el):'',tag:el?el.tagName.toLowerCase():'',rect:rect(range.getBoundingClientRect()),viewport:vp(),route:location.pathname})}function schedSel(){clearTimeout(selTimer);selTimer=setTimeout(emitSel,90)}function ensureBox(){if(box)return box;box=document.createElement('div');box.id='__adeck_pick_box';box.style.cssText='position:fixed;pointer-events:none;z-index:2147483647;border:2px solid #164d40;background:rgba(22,77,64,0.12);border-radius:4px;display:none;box-sizing:border-box;transition:all 60ms ease';(document.body||document.documentElement).appendChild(box);return box}function setPick(on){pick=!!on;document.documentElement.style.cursor=pick?'crosshair':'';if(box&&!pick)box.style.display='none'}document.addEventListener('selectionchange',schedSel);document.addEventListener('mouseup',schedSel);document.addEventListener('touchend',schedSel);document.addEventListener('keyup',schedSel);document.addEventListener('pointermove',function(e){if(!pick)return;var el=e.target;if(!el||el===document.documentElement||el===document.body||el===box)return;var r=el.getBoundingClientRect(),b=ensureBox();b.style.left=r.left+'px';b.style.top=r.top+'px';b.style.width=r.width+'px';b.style.height=r.height+'px';b.style.display='block'},true);document.addEventListener('click',function(e){if(!pick)return;var el=e.target;if(!el||el===box)return;e.preventDefault();e.stopPropagation();e.stopImmediatePropagation();setPick(false);var txt=(el.innerText||el.getAttribute('aria-label')||el.getAttribute('alt')||'').trim().replace(/\\s+/g,' ').slice(0,240);post({type:'artideck-cloud:picked',kind:'element',selector:selOf(el),tag:el.tagName.toLowerCase(),text:txt,rect:rect(el.getBoundingClientRect()),viewport:vp(),route:location.pathname})},true);document.addEventListener('keydown',function(e){if(pick&&e.key==='Escape'){setPick(false);post({type:'artideck-cloud:pick-cancel'})}},true);window.addEventListener('message',function(e){if(e.source!==window.parent||!e.data||typeof e.data!=='object')return;if(e.data.type==='artideck-cloud:pick')setPick(!!e.data.active);else if(e.data.type==='artideck-cloud:clear-selection'){hadSel=false;try{getSelection&&getSelection().removeAllRanges()}catch(err){}}});post({type:'artideck-cloud:ready',route:location.pathname,title:document.title||'',viewport:vp()})})();`;

function injectHtmlBridge(html: string) {
  const tag = `<script id="__adeck_cloud_bridge">${HTML_BRIDGE}</script>`;
  const lower = html.toLowerCase();
  const bodyEnd = lower.lastIndexOf('</body>');
  if (bodyEnd >= 0) return html.slice(0, bodyEnd) + tag + html.slice(bodyEnd);
  const htmlEnd = lower.lastIndexOf('</html>');
  if (htmlEnd >= 0) return html.slice(0, htmlEnd) + tag + html.slice(htmlEnd);
  return html + tag;
}

export async function content(c: C) {
  if (origin(c) !== contentOrigin(c)) fail(404, 'Unknown content origin');
  const { id, v, exp, sig } = c.req.param();
  const until = Number(exp),
    version = Number(v);
  if (
    !Number.isSafeInteger(until) ||
    until <= Date.now() ||
    !Number.isSafeInteger(version) ||
    !/^[0-9a-f]{64}$/.test(sig)
  )
    fail(403, 'Invalid grant');
  const a = await lookup(c, id);
  if (!equalDigest(c, sig, await sign(c, a, version, until))) fail(403, 'Invalid grant');
  let path: string;
  try {
    path = decodeURIComponent(new URL(c.req.url).pathname.split('/').slice(6).join('/'));
  } catch {
    fail(400, 'Invalid path');
  }
  if (!safePath(path)) fail(400, 'Invalid path');
  const hash = await sql(
    c,
    'SELECT hash FROM files WHERE artifact=? AND version=? AND path=?',
    id,
    version,
    path,
  ).first<string>('hash');
  const object = hash && (await c.env.BLOBS.get(hash));
  if (!object) fail(404, 'File unavailable');
  const type = getMimeType(path) || 'application/octet-stream';
  const body =
    type.startsWith('text/html') && c.req.query('bridge') === '1'
      ? injectHtmlBridge(await object.text())
      : object.body;
  return new Response(body, {
    headers: {
      'Content-Type': type,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-store',
      'Referrer-Policy': 'no-referrer',
      'Access-Control-Allow-Origin': '*',
      'Content-Security-Policy':
        "sandbox allow-scripts; default-src 'none'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; base-uri 'none'; form-action 'none'",
    },
  });
}
