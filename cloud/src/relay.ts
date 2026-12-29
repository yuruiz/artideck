import { DurableObject } from 'cloudflare:workers';
import { random } from './core';
import { RelayProtocol, type Peer } from './relay-protocol';

const peer = (ws: WebSocket): Peer => ws.deserializeAttachment();

// One personal account per deployment. Large hello lists live outside the
// 2 KiB socket attachment so routing also works after hibernation.
export class Relay extends DurableObject<unknown> {
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS routes (id TEXT,conn TEXT,PRIMARY KEY(id,conn))',
    );
  }
  private host(id: string) {
    const routes = this.ctx.storage.sql.exec(
      'SELECT conn FROM routes WHERE id=? ORDER BY rowid DESC',
      id,
    );
    for (const row of routes) {
      const ws = this.ctx.getWebSockets(String(row.conn))[0];
      if (ws?.readyState === WebSocket.OPEN) return ws;
    }
  }
  private readonly protocol = new RelayProtocol<WebSocket>({
    peer,
    sockets: (tag) => this.ctx.getWebSockets(tag),
    host: (id) => this.host(id),
    announce: (ws, p, ids) => {
      ws.serializeAttachment(p);
      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec('DELETE FROM routes WHERE conn=?', p.conn);
        this.ctx.storage.sql.exec(
          'INSERT OR IGNORE INTO routes SELECT value,? FROM json_each(?)',
          p.conn,
          JSON.stringify(ids),
        );
      });
    },
  });

  async fetch(request: Request) {
    const [, , , , id] = new URL(request.url).pathname.split('/');
    const pair = new WebSocketPair(),
      ws = pair[1],
      conn = random();
    this.ctx.acceptWebSocket(ws, [id ? 'viewer' : 'host', conn]);
    ws.serializeAttachment({ id, conn });
    if (id) this.protocol.refresh();
    return new Response(null, { status: 101, webSocket: pair[0] });
  }
  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    this.protocol.message(ws, message);
  }
  async webSocketClose(ws: WebSocket) {
    this.ctx.storage.sql.exec('DELETE FROM routes WHERE conn=?', peer(ws).conn);
    this.protocol.refresh();
  }
  async webSocketError(ws: WebSocket) {
    await this.webSocketClose(ws);
  }
}
