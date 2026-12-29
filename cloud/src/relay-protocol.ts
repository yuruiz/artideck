import { address } from './core';

export interface Peer {
  conn: string;
  id?: string;
  machine?: string;
  version?: string;
  documentFormat?: number;
}

interface Socket {
  readyState: number;
  send(data: string): void;
}

interface Routing<S extends Socket> {
  peer(socket: S): Peer;
  sockets(tag: string): S[];
  host(id: string): S | undefined;
  announce(socket: S, peer: Peer, ids: string[]): void;
}

function send(ws: Socket, frame: unknown) {
  if (ws.readyState === 1) ws.send(JSON.stringify(frame));
}

export class RelayProtocol<S extends Socket> {
  constructor(private readonly routing: Routing<S>) {}
  private presence(viewer: S) {
    const id = this.routing.peer(viewer).id!;
    const host = this.routing.host(id),
      p = host && this.routing.peer(host);
    send(viewer, {
      t: 'presence',
      online: !!host,
      version: p?.version,
      documentFormat: p?.documentFormat,
      daemon: !!host,
      machine: p?.machine,
    });
  }
  refresh() {
    for (const viewer of this.routing.sockets('viewer')) this.presence(viewer);
    for (const host of this.routing.sockets('host')) {
      const ids = [
        ...new Set(
          this.routing
            .sockets('viewer')
            .filter((v) => v.readyState === 1)
            .map((v) => this.routing.peer(v).id!)
            .filter((id) => this.routing.host(id) === host),
        ),
      ];
      send(host, { t: 'watch', ids });
    }
  }
  message(ws: S, message: string | ArrayBuffer) {
    if (typeof message !== 'string' || message === 'pong') return;
    let f;
    try {
      f = JSON.parse(message);
    } catch {
      return;
    }
    if (!f || typeof f !== 'object') return;
    const p = this.routing.peer(ws);
    if (p.id) {
      if (f.t !== 'request' || !Number.isSafeInteger(f.rid)) return;
      const host = this.routing.host(p.id);
      if (!host) return send(ws, { t: 'error', rid: f.rid, error: 'offline' });
      return send(host, { t: 'request', id: p.id, conn: p.conn, rid: f.rid, body: f.body });
    }
    if (f.t === 'hello' && Array.isArray(f.ids)) {
      this.routing.announce(
        ws,
        {
          conn: p.conn,
          version: f.version,
          documentFormat: f.documentFormat,
          machine: f.local?.hostId,
        },
        f.ids.filter((id: unknown) => typeof id === 'string' && address.test(id)),
      );
      this.refresh();
    } else if (f.t === 'reply' || f.t === 'error' || f.t === 'event') {
      const viewers =
        typeof f.conn === 'string' ? this.routing.sockets(f.conn) : this.routing.sockets('viewer');
      for (const viewer of viewers) {
        const id = this.routing.peer(viewer).id;
        if (
          !id ||
          this.routing.host(id) !== ws ||
          (!f.conn && f.id !== id) ||
          (f.id && f.id !== id)
        )
          continue;
        if (f.t === 'event') send(viewer, { t: 'event', body: f.body });
        else if (f.conn) send(viewer, { t: f.t, rid: f.rid, body: f.body, error: f.error });
      }
    }
  }
}
