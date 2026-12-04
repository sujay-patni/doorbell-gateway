import { DurableObject } from 'cloudflare:workers';
import {
  Close,
  silentLogger,
  TUNNEL_SUBPROTOCOL,
  TunnelHub,
  type CallRequest,
  type Frame,
  type InstallRecord,
  type StoredCatalog,
  type TunnelConnection,
  type TunnelSocket,
} from '@doorbell-mcp/gateway-core';
import { installPath, registry, type Env } from './env.ts';

interface SocketState {
  install: InstallRecord;
  acceptUntil: number;
  idleUntil: number;
}

/** Owns one install's tunnel and rehydrates verified sockets from hibernation attachments. */
export class InstallHub extends DurableObject<Env> {
  private readonly hub: TunnelHub;
  private readonly connections = new Map<WebSocket, TunnelConnection>();
  private readonly operations = new Map<string, AbortController>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const store = () => registry(env);
    this.hub = new TunnelHub({
      issuer: env.PUBLIC_URL.replace(/\/+$/, ''),
      logger: silentLogger,
      storage: {
        getInstall: (id) => store().getInstall(id),
        touchInstall: (id, at) => store().touchInstall(id, at),
        getCatalog: async (id) => {
          const catalog = await store().getCatalog(id);
          return catalog ? (JSON.parse(catalog) as StoredCatalog) : undefined;
        },
        putCatalog: (id, catalog) => store().putCatalog(id, JSON.stringify(catalog)),
      },
    });
    this.hub.handlers = {
      pairResult: (id, frame) => store().pairResult(id, JSON.stringify(frame)),
      grantSync: (id, frame) => store().grantSync(id, JSON.stringify(frame)),
      grantsHash: (id) => store().grantsHash(id),
    };
    ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair('{"v":1,"t":"ping"}', '{"v":1,"t":"pong"}'),
    );
    for (const socket of ctx.getWebSockets()) {
      const state = socket.deserializeAttachment() as SocketState | null;
      if (!state) {
        socket.close(Close.handshakeTimeout, 'Handshake interrupted');
      } else {
        this.connections.set(
          socket,
          this.hub.resume(state.install, this.transport(socket), state.acceptUntil),
        );
      }
    }
  }

  override fetch(request: Request): Response {
    const id = installPath(new URL(request.url).pathname);
    const protocols = request.headers
      .get('sec-websocket-protocol')
      ?.split(',')
      .map((p) => p.trim());
    if (!id || !protocols?.includes(TUNNEL_SUBPROTOCOL)) {
      return new Response('Invalid tunnel upgrade', { status: 400 });
    }
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    this.connections.set(server, this.hub.open(id, this.transport(server)));
    return new Response(null, {
      status: 101,
      webSocket: client,
      headers: { 'sec-websocket-protocol': TUNNEL_SUBPROTOCOL },
    });
  }

  override async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const connection = this.connections.get(socket);
    if (typeof message === 'string') await connection?.onMessage(message);
    else connection?.terminate(Close.protocol, 'Binary frames are not allowed');
  }

  override webSocketClose(socket: WebSocket): void {
    this.connections.get(socket)?.onClose();
    this.connections.delete(socket);
  }

  override webSocketError(socket: WebSocket): void {
    this.webSocketClose(socket);
  }

  override async alarm(): Promise<void> {
    let next = Infinity;
    for (const [socket, connection] of this.connections) {
      const state = socket.deserializeAttachment() as SocketState | null;
      if (!state) continue;
      if (state.idleUntil <= Date.now()) connection.expireIdle();
      else next = Math.min(next, state.idleUntil);
    }
    if (Number.isFinite(next)) await this.ctx.storage.setAlarm(next);
  }

  isConnected(id: string): boolean {
    return this.hub.isConnected(id);
  }

  acceptUntil(id: string): number {
    return this.hub.acceptUntil(id);
  }

  send(id: string, frame: string): boolean {
    return this.hub.send(id, JSON.parse(frame) as Frame);
  }

  waitForConnection(id: string, deadline: number, operation: string): Promise<boolean> {
    return this.withCancellation(operation, (signal) =>
      this.hub.waitForConnection(id, deadline - Date.now(), signal),
    );
  }

  async call(id: string, request: string, operation: string): Promise<string> {
    return this.withCancellation(operation, async (signal) =>
      JSON.stringify(await this.hub.call(id, JSON.parse(request) as CallRequest, signal)),
    );
  }

  cancel(operation: string): void {
    this.operations.get(operation)?.abort();
  }

  private async withCancellation<T>(operation: string, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    this.operations.set(operation, controller);
    try {
      return await run(controller.signal);
    } finally {
      this.operations.delete(operation);
    }
  }

  private transport(socket: WebSocket): TunnelSocket {
    const update = (change: Partial<SocketState>) => {
      const state = socket.deserializeAttachment() as SocketState | null;
      if (state) socket.serializeAttachment({ ...state, ...change });
    };
    return {
      send: (text) => socket.send(text),
      close: (code, reason) => {
        this.connections.delete(socket);
        socket.close(code, reason);
      },
      rememberAuth: (install) =>
        socket.serializeAttachment({ install, acceptUntil: 0, idleUntil: 0 } satisfies SocketState),
      rememberAcceptUntil: (acceptUntil) => update({ acceptUntil }),
      scheduleIdle: (idleUntil) => {
        update({ idleUntil });
        this.ctx.waitUntil(this.ctx.storage.setAlarm(idleUntil));
      },
    };
  }
}
