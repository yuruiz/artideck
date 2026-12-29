import { type IncomingMessage, STATUS_CODES } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import { type Env, random } from '../core';
import worker from '../index';
import { type Peer, RelayProtocol } from '../relay-protocol';

export function reject(socket: Duplex, status: number) {
  socket.end(
    'HTTP/1.1 ' +
      status +
      ' ' +
      STATUS_CODES[status] +
      '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
  );
}

export class NodeRelay {
  private readonly server = new WebSocketServer({ noServer: true });
  private readonly peers = new Map<WebSocket, Peer>();
  // Newest hello wins. Keep older routes for fallback when a hub disconnects.
  private readonly routes = new Map<WebSocket, Set<string>>();
  private readonly protocol = new RelayProtocol<WebSocket>({
    peer: (ws) => this.peers.get(ws)!,
    sockets: (tag) =>
      [...this.peers.keys()].filter((ws) => {
        const p = this.peers.get(ws)!;
        return tag === (p.id ? 'viewer' : 'host') || tag === p.conn;
      }),
    host: (id) => {
      let host;
      for (const [ws, ids] of this.routes)
        if (ids.has(id) && ws.readyState === WebSocket.OPEN) host = ws;
      return host;
    },
    announce: (ws, peer, ids) => {
      this.peers.set(ws, peer);
      this.routes.delete(ws);
      this.routes.set(ws, new Set(ids));
    },
  });

  async upgrade(req: IncomingMessage, socket: Duplex, head: Buffer, request: Request, env: Env) {
    const path = new URL(request.url).pathname;
    if (req.method !== 'GET' || !path.startsWith('/api/relay/')) return reject(socket, 404);
    // Only the authorized Hono relay route calls the binding. Node Fetch cannot
    // construct a 101, so defer the real handshake to ws after middleware returns.
    let accepted = false;
    const res = await worker.fetch(request, {
      ...env,
      RELAY: {
        getByName: () => ({
          fetch: async () => {
            accepted = true;
            return new Response(null, { status: 204 });
          },
        }),
      },
    });
    if (!accepted || res.status !== 204) return reject(socket, res.ok ? 404 : res.status);
    this.server.handleUpgrade(req, socket, head, (ws) => {
      const id = path.split('/')[4];
      this.peers.set(ws, { id, conn: random() });
      ws.on('error', () => ws.terminate());
      ws.on('close', () => {
        this.peers.delete(ws);
        this.routes.delete(ws);
        this.protocol.refresh();
      });
      ws.on('message', (bytes, binary) => {
        if (binary) return;
        const message = bytes.toString();
        if (message === 'ping') ws.send('pong');
        else this.protocol.message(ws, message);
      });
      if (id) this.protocol.refresh();
    });
  }

  terminate() {
    for (const ws of this.peers.keys()) ws.terminate();
  }

  close() {
    for (const ws of this.peers.keys()) ws.close(1001, 'Server shutdown');
    this.server.close();
  }
}
