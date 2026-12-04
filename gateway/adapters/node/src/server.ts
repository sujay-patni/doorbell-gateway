import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Context } from 'hono';
import { getRequestListener } from '@hono/node-server';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  createGateway,
  type Gateway,
  type GatewayOptions,
  TUNNEL_SUBPROTOCOL,
} from '@doorbell-mcp/gateway-core';

export interface NodeGateway {
  gateway: Gateway;
  server: Server;
  /** The port actually bound (useful with port 0). */
  port: number;
  close(): Promise<void>;
}

/**
 * Where the client IP for registration limits comes from.
 * - `socket` (default): the TCP peer. Correct when clients connect directly.
 * - `cf-connecting-ip`: Cloudflare's header. Use only behind Cloudflare, or anyone can forge it.
 * - `x-forwarded-for`: the last entry, the one your own reverse proxy appended. Use only behind exactly
 *   one trusted proxy.
 */
export type ClientIpSource = 'socket' | 'cf-connecting-ip' | 'x-forwarded-for';

export function clientIpFrom(source: ClientIpSource): (c: Context) => string | undefined {
  if (source === 'cf-connecting-ip') return (c) => c.req.header('cf-connecting-ip')?.trim() || undefined;
  if (source === 'x-forwarded-for') {
    return (c) =>
      c.req
        .header('x-forwarded-for')
        ?.split(',')
        .map((p) => p.trim())
        .filter(Boolean)
        .pop();
  }
  return (c) =>
    (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket
      ?.remoteAddress;
}

/** How often the adapter deletes idle installs (when `idleInstallMs` is on). */
const EXPIRY_SWEEP_MS = 3_600_000;

/** Starts a gateway on Node's HTTP server, with WebSocket tunnels on `/t/<installId>`. */
export async function startNodeGateway(
  options: GatewayOptions & { port: number; host?: string; clientIpSource?: ClientIpSource },
): Promise<NodeGateway> {
  const gateway = createGateway({
    ...options,
    clientIp: options.clientIp ?? clientIpFrom(options.clientIpSource ?? 'socket'),
  });
  const listener = getRequestListener(gateway.app.fetch);
  const server = createServer(listener);
  const maxPayload = gateway.hub.limits.maxFrameBytes;
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload,
    handleProtocols: (protocols) => (protocols.has(TUNNEL_SUBPROTOCOL) ? TUNNEL_SUBPROTOCOL : false),
  });

  server.on('upgrade', (req, socket, head) => {
    const match = /^\/t\/([A-Za-z0-9_-]{8,64})$/.exec(new URL(req.url ?? '/', 'http://x').pathname);
    const protocols = (req.headers['sec-websocket-protocol'] ?? '').split(',').map((p) => p.trim());
    if (!match || !protocols.includes(TUNNEL_SUBPROTOCOL)) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws: WebSocket) => {
      const conn = gateway.hub.open(match[1]!, {
        send: (text) => ws.send(text),
        close: (code, reason) => ws.close(code, reason),
      });
      ws.on('message', (data, isBinary) => {
        if (isBinary) return conn.terminate(4400, 'Binary frames are not allowed');
        void conn.onMessage(data.toString());
      });
      ws.on('close', () => conn.onClose());
      ws.on('error', () => conn.onClose());
    });
  });

  await new Promise<void>((resolve) => server.listen(options.port, options.host ?? '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const sweep = () =>
    void gateway.expireIdleInstalls().catch(() => {
      options.logger?.('error', { event: 'install.expiry_failed' });
    });
  sweep();
  const sweeper = setInterval(sweep, EXPIRY_SWEEP_MS);
  sweeper.unref();
  return {
    gateway,
    server,
    port,
    close: () =>
      new Promise<void>((resolve) => {
        clearInterval(sweeper);
        for (const client of wss.clients) client.terminate();
        wss.close();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
