import { catalogHash, checkCatalog } from './catalog.ts';
import { b64urlDecode, b64urlEncode, randomBytes, randomId, utf8 } from './encoding.ts';
import type { Logger } from './log.ts';
import type { InstallRecord, Storage } from './storage.ts';

/** The adapter's WebSocket, reduced to what the hub needs (Node `ws`, Workers WebSocket, test doubles). */
export interface TunnelSocket {
  send(text: string): void;
  close(code: number, reason: string): void;
  /** Hibernating adapters record verified connection state independently of this JS instance. */
  rememberAuth?(install: InstallRecord): void;
  rememberAcceptUntil?(until: number): void;
  scheduleIdle?(at: number): void;
}

export interface TunnelLimits {
  maxFrameBytes: number;
  maxConcurrent: number;
  callTimeoutMs: number;
  approvalTimeoutMs: number;
  idleCloseMs: number;
}

export const DEFAULT_LIMITS: TunnelLimits = {
  maxFrameBytes: 2 * 1024 * 1024,
  maxConcurrent: 8,
  callTimeoutMs: 30_000,
  approvalTimeoutMs: 60_000,
  idleCloseMs: 180_000,
};

export const TUNNEL_SUBPROTOCOL = 'doorbell.tunnel.v1';
export const SIGNATURE_CONTEXT = 'doorbell-tunnel-v1';

export const Close = {
  protocol: 4400,
  auth: 4401,
  unknownInstall: 4404,
  handshakeTimeout: 4408,
  replaced: 4409,
  tooLarge: 4413,
  rateLimited: 4429,
} as const;

export interface CallGrant {
  grantId: string;
  clientId: string;
  clientName?: string;
  scopes: string[];
}

export interface CallRequest {
  grant: CallGrant;
  mcp: {
    protocolVersion: string;
    method: 'tools/call' | 'resources/read';
    name?: string;
    params: Record<string, unknown>;
    clientInfo?: { name: string; version: string };
  };
  deadline: number;
}

export type CallOutcome =
  | { outcome: 'result'; result: Record<string, unknown> }
  | { outcome: 'error'; error: { code: number; message: string; data?: unknown } }
  | { outcome: 'unavailable'; reason: 'not_connected' | 'deadline' | 'disconnected' | 'cancelled' };

interface Pending {
  resolve: (o: CallOutcome) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface TunnelHubOptions {
  storage: Pick<Storage, 'getInstall' | 'touchInstall' | 'getCatalog' | 'putCatalog'>;
  logger: Logger;
  /** The gateway's issuer URL; part of the signed handshake so a signature cannot be replayed elsewhere. */
  issuer: string;
  limits?: Partial<TunnelLimits>;
  handshakeTimeoutMs?: number;
  now?: () => number;
}

/** Hooks the authorization layer installs to handle pairing and grant frames. */
export interface TunnelHandlers {
  pairResult(installId: string, frame: Record<string, unknown>): Promise<void>;
  grantSync(installId: string, frame: Record<string, unknown>): Promise<void>;
  grantsHash(installId: string): Promise<string>;
}

/** Connector operations used by the gateway HTTP endpoints. */
export interface GatewayTunnel {
  readonly limits: TunnelLimits;
  handlers?: TunnelHandlers;
  isConnected(installId: string): boolean | Promise<boolean>;
  acceptUntil(installId: string): number | Promise<number>;
  send(installId: string, frame: Frame): boolean | Promise<boolean>;
  waitForConnection(installId: string, ms: number, signal?: AbortSignal): Promise<boolean>;
  call(installId: string, request: CallRequest, signal?: AbortSignal): Promise<CallOutcome>;
}

/** How far ahead an app may open its "Accept new connection" window. */
export const MAX_ACCEPT_WINDOW_MS = 10 * 60_000;

/** Owns the live tunnel of each install and the calls in flight on it. */
export class TunnelHub implements GatewayTunnel {
  readonly limits: TunnelLimits;
  handlers: TunnelHandlers | undefined;
  private readonly live = new Map<string, TunnelConnection>();
  private readonly waiters = new Map<string, Set<() => void>>();
  private readonly accepting = new Map<string, number>();

  readonly options: TunnelHubOptions;

  constructor(options: TunnelHubOptions) {
    this.options = options;
    this.limits = { ...DEFAULT_LIMITS, ...options.limits };
  }

  now(): number {
    return this.options.now?.() ?? Date.now();
  }

  /** Called by the adapter when a WebSocket to `/t/<installId>` opens. */
  open(installId: string, socket: TunnelSocket): TunnelConnection {
    return new TunnelConnection(this, installId, socket);
  }

  /** Restores a previously verified connection on an adapter-owned, still-open socket. */
  resume(install: InstallRecord, socket: TunnelSocket, acceptUntil: number): TunnelConnection {
    const conn = new TunnelConnection(this, install.id, socket, install);
    this.setLive(install.id, conn);
    this.setAccept(install.id, acceptUntil);
    return conn;
  }

  isConnected(installId: string): boolean {
    return this.live.has(installId);
  }

  /** Until when (epoch ms) the install accepts new pairings; 0 when closed. */
  acceptUntil(installId: string): number {
    return this.live.has(installId) ? (this.accepting.get(installId) ?? 0) : 0;
  }

  /** Sends a frame to the install's live tunnel. Returns false when it is not connected. */
  send(installId: string, frame: { v: number; t: string } & Record<string, unknown>): boolean {
    const conn = this.live.get(installId);
    if (!conn || !conn.isAuthenticated) return false;
    conn.sendFrame(frame);
    return true;
  }

  /** @internal */
  setAccept(installId: string, until: number): void {
    const capped = Math.min(until, this.now() + MAX_ACCEPT_WINDOW_MS);
    if (capped <= this.now()) this.accepting.delete(installId);
    else this.accepting.set(installId, capped);
  }

  /** Resolves true as soon as the install has a live tunnel, false after `ms` or on abort. */
  waitForConnection(installId: string, ms: number, signal?: AbortSignal): Promise<boolean> {
    if (this.live.has(installId)) return Promise.resolve(true);
    if (ms <= 0 || signal?.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      const set = this.waiters.get(installId) ?? new Set();
      this.waiters.set(installId, set);
      const done = (value: boolean) => {
        clearTimeout(timer);
        set.delete(onLive);
        if (set.size === 0) this.waiters.delete(installId);
        signal?.removeEventListener('abort', onAbort);
        resolve(value);
      };
      const onLive = () => done(true);
      const onAbort = () => done(false);
      const timer = setTimeout(() => done(false), ms);
      set.add(onLive);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  /** Forwards one call to the install's app. Never throws. */
  async call(installId: string, request: CallRequest, signal?: AbortSignal): Promise<CallOutcome> {
    const conn = this.live.get(installId);
    if (!conn) return { outcome: 'unavailable', reason: 'not_connected' };
    return conn.call(request, signal);
  }

  /** @internal */
  setLive(installId: string, conn: TunnelConnection): void {
    const previous = this.live.get(installId);
    this.live.set(installId, conn);
    if (previous && previous !== conn) previous.terminate(Close.replaced, 'Replaced by a newer connection');
    const set = this.waiters.get(installId);
    if (set) for (const notify of [...set]) notify();
  }

  /** @internal */
  clearLive(installId: string, conn: TunnelConnection): void {
    if (this.live.get(installId) === conn) {
      this.live.delete(installId);
      this.accepting.delete(installId);
    }
  }
}

export type Frame = { v: number; t: string } & Record<string, unknown>;

export class TunnelConnection {
  private readonly nonce = b64urlEncode(randomBytes(32));
  private readonly challengeTs: number;
  private install: InstallRecord | undefined;
  private authenticated = false;
  private closed = false;
  private readonly pending = new Map<string, Pending>();
  private inFlight = 0;
  private readonly slotWaiters: (() => void)[] = [];
  private readonly handshakeTimer?: ReturnType<typeof setTimeout>;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private queue: Promise<void> = Promise.resolve();

  private readonly hub: TunnelHub;
  readonly installId: string;
  private readonly socket: TunnelSocket;

  constructor(hub: TunnelHub, installId: string, socket: TunnelSocket, verified?: InstallRecord) {
    this.hub = hub;
    this.installId = installId;
    this.socket = socket;
    this.challengeTs = hub.now();
    if (verified) {
      this.install = verified;
      this.authenticated = true;
      return;
    }
    this.send({ v: 1, t: 'challenge', nonce: this.nonce, gw: hub.options.issuer, ts: this.challengeTs });
    this.handshakeTimer = setTimeout(
      () => this.terminate(Close.handshakeTimeout, 'Handshake timeout'),
      hub.options.handshakeTimeoutMs ?? 30_000,
    );
  }

  get isAuthenticated(): boolean {
    return this.authenticated;
  }

  /** Feed every received text frame here. Frames are processed in order. */
  onMessage(text: string): Promise<void> {
    this.queue = this.queue
      .then(() => this.handle(text))
      .catch(() => {
        this.terminate(Close.protocol, 'Internal error');
      });
    return this.queue;
  }

  /** Call when the socket closed for any reason. */
  onClose(): void {
    if (this.closed) return;
    this.closed = true;
    this.cleanup('disconnected');
  }

  terminate(code: number, reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.log('info', { event: 'tunnel.close', code, reason });
    try {
      this.socket.close(code, reason);
    } catch {
      // Already closed.
    }
    this.cleanup('disconnected');
  }

  private cleanup(reason: 'disconnected'): void {
    clearTimeout(this.handshakeTimer);
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.hub.clearLive(this.installId, this);
    for (const [rid, p] of this.pending) {
      clearTimeout(p.timer);
      p.resolve({ outcome: 'unavailable', reason });
      this.pending.delete(rid);
    }
    for (const w of this.slotWaiters.splice(0)) w();
  }

  async call(request: CallRequest, signal?: AbortSignal): Promise<CallOutcome> {
    if (!this.authenticated || this.closed) return { outcome: 'unavailable', reason: 'not_connected' };
    if (signal?.aborted) return { outcome: 'unavailable', reason: 'cancelled' };
    if (request.deadline <= this.hub.now()) return { outcome: 'unavailable', reason: 'deadline' };
    if (!(await this.acquireSlot(request.deadline, signal))) {
      return {
        outcome: 'unavailable',
        reason: signal?.aborted ? 'cancelled' : this.closed ? 'disconnected' : 'deadline',
      };
    }
    const rid = randomId('r');
    const started = this.hub.now();
    try {
      if (signal?.aborted) return { outcome: 'unavailable', reason: 'cancelled' };
      if (this.closed) return { outcome: 'unavailable', reason: 'disconnected' };
      if (request.deadline <= this.hub.now()) return { outcome: 'unavailable', reason: 'deadline' };
      this.resetIdle();
      return await new Promise<CallOutcome>((resolve) => {
        const finish = (o: CallOutcome) => {
          signal?.removeEventListener('abort', onAbort);
          resolve(o);
        };
        const onAbort = () => {
          const p = this.pending.get(rid);
          if (!p) return;
          clearTimeout(p.timer);
          this.pending.delete(rid);
          this.send({ v: 1, t: 'cancel', rid, reason: 'client_gone' });
          finish({ outcome: 'unavailable', reason: 'cancelled' });
        };
        const timer = setTimeout(
          () => {
            this.pending.delete(rid);
            this.send({ v: 1, t: 'cancel', rid, reason: 'deadline' });
            finish({ outcome: 'unavailable', reason: 'deadline' });
          },
          Math.max(0, request.deadline - this.hub.now()),
        );
        this.pending.set(rid, { resolve: finish, timer });
        signal?.addEventListener('abort', onAbort, { once: true });
        this.send({
          v: 1,
          t: 'call',
          rid,
          deadline: request.deadline,
          grant: request.grant,
          mcp: request.mcp,
        });
      });
    } finally {
      this.releaseSlot();
      this.log('info', {
        event: 'tunnel.call',
        rid,
        method: request.mcp.method,
        // Tool names come from the catalog; resource URIs can carry data, so they are never logged.
        ...(request.mcp.method === 'tools/call' &&
          request.mcp.name !== undefined && { tool: request.mcp.name }),
        ms: this.hub.now() - started,
      });
    }
  }

  private acquireSlot(deadline: number, signal?: AbortSignal): Promise<boolean> {
    if (this.inFlight < this.hub.limits.maxConcurrent) {
      this.inFlight++;
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => done(false), Math.max(0, deadline - this.hub.now()));
      const waiter = () => {
        if (this.closed || signal?.aborted) return done(false);
        this.inFlight++;
        done(true);
      };
      const onAbort = () => done(false);
      const done = (ok: boolean) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        const i = this.slotWaiters.indexOf(waiter);
        if (i >= 0) this.slotWaiters.splice(i, 1);
        resolve(ok);
      };
      this.slotWaiters.push(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  private releaseSlot(): void {
    this.inFlight--;
    this.slotWaiters.shift()?.();
  }

  private resetIdle(): void {
    if (this.socket.scheduleIdle) {
      this.socket.scheduleIdle(this.hub.now() + this.hub.limits.idleCloseMs);
      return;
    }
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.expireIdle(), this.hub.limits.idleCloseMs);
  }

  /** Invoked by a hibernating adapter's alarm or the in-process idle timer. */
  expireIdle(): void {
    if (this.closed) return;
    if (this.pending.size > 0) return this.resetIdle();
    this.send({ v: 1, t: 'bye', reason: 'idle' });
    this.terminate(1000, 'Idle');
  }

  private async handle(text: string): Promise<void> {
    if (this.closed) return;
    if (utf8(text).length > this.hub.limits.maxFrameBytes)
      return this.terminate(Close.tooLarge, 'Frame too large');
    let frame: Frame;
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error();
      frame = parsed as Frame;
      if (frame.v !== 1 || typeof frame.t !== 'string') throw new Error();
    } catch {
      this.send({ v: 1, t: 'error', code: 'bad_frame', message: 'Invalid frame' });
      return this.terminate(Close.protocol, 'Invalid frame');
    }

    if (!this.authenticated) {
      if (frame.t !== 'hello') return this.terminate(Close.auth, 'Authentication failed');
      return this.hello(frame);
    }

    switch (frame.t) {
      case 'catalog.publish':
        return this.publish(frame);
      case 'result':
        return this.result(frame);
      case 'accept.set':
        if (typeof frame['until'] === 'number') {
          this.hub.setAccept(this.installId, frame['until']);
          this.socket.rememberAcceptUntil?.(this.hub.acceptUntil(this.installId));
        }
        return;
      case 'pair.result':
        return this.hub.handlers?.pairResult(this.installId, frame);
      case 'grant.sync':
        return this.hub.handlers?.grantSync(this.installId, frame);
      case 'ping':
        this.send({ v: 1, t: 'pong', ts: typeof frame['ts'] === 'number' ? frame['ts'] : this.hub.now() });
        return;
      case 'pong':
        return;
      case 'bye':
        return this.terminate(1000, 'Bye');
      case 'error':
        this.log('warn', { event: 'tunnel.app_error', code: String(frame['code']) });
        return;
      default:
        this.send({ v: 1, t: 'error', code: 'bad_frame', message: `Unexpected frame type` });
    }
  }

  private async hello(frame: Frame): Promise<void> {
    const fail = (reason: string) => {
      this.log('warn', { event: 'tunnel.auth_failed', reason });
      this.terminate(Close.auth, 'Authentication failed');
    };
    if (this.hub.now() - this.challengeTs > 30_000) return fail('late');
    if (frame['installId'] !== this.installId) return fail('install_mismatch');
    const install = await this.hub.options.storage.getInstall(this.installId);
    if (!install) {
      // Distinct close code so the app knows to register again (for example after idle expiry).
      this.log('warn', { event: 'tunnel.auth_failed', reason: 'unknown_install' });
      return this.terminate(Close.unknownInstall, 'Unknown install');
    }
    if (frame['alg'] !== install.alg || typeof frame['sig'] !== 'string') return fail('alg');
    const message = [
      SIGNATURE_CONTEXT,
      this.hub.options.issuer,
      this.installId,
      this.nonce,
      String(this.challengeTs),
    ].join('\n');
    if (!(await verifySignature(install, frame['sig'], message))) return fail('signature');
    if (this.closed) return;

    clearTimeout(this.handshakeTimer);
    this.install = install;
    this.authenticated = true;
    await this.hub.options.storage.touchInstall(this.installId, this.hub.now());
    const stored = await this.hub.options.storage.getCatalog(this.installId);
    const grantsHash = this.hub.handlers ? await this.hub.handlers.grantsHash(this.installId) : undefined;
    if (this.closed) return;
    this.hub.setLive(this.installId, this);
    this.socket.rememberAuth?.(install);
    this.resetIdle();
    this.send({
      v: 1,
      t: 'welcome',
      session: randomId('s'),
      limits: this.hub.limits,
      needCatalog: stored?.hash !== frame['catalogHash'],
      needGrants: grantsHash !== undefined && grantsHash !== frame['grantsHash'],
      pending: 0,
    });
    this.log('info', { event: 'tunnel.open' });
  }

  private async publish(frame: Frame): Promise<void> {
    const claimed = typeof frame['hash'] === 'string' ? frame['hash'] : '';
    const { catalog, problems } = checkCatalog(frame['catalog']);
    const ack = (accepted: boolean, list: { path: string; message: string }[]) =>
      this.send({ v: 1, t: 'catalog.ack', hash: claimed, accepted, problems: list });
    const reported = problems.map(({ path, message }) => ({ path, message }));
    if (!catalog) {
      this.log('warn', { event: 'catalog.rejected', code: problems.length });
      return ack(false, reported);
    }
    if (this.install && catalog.app.id !== this.install.appId) {
      return ack(false, [{ path: '/app/id', message: 'App id differs from the registered install' }]);
    }
    const actual = await catalogHash(catalog);
    if (actual !== claimed) return ack(false, [{ path: '', message: `Hash mismatch: expected ${actual}` }]);
    await this.hub.options.storage.putCatalog(this.installId, {
      hash: actual,
      catalog,
      updatedAt: this.hub.now(),
    });
    this.log('info', { event: 'catalog.stored' });
    ack(true, reported);
  }

  private result(frame: Frame): void {
    const rid = frame['rid'];
    if (typeof rid !== 'string') return;
    const p = this.pending.get(rid);
    if (!p) return; // Late or unknown: dropped.
    clearTimeout(p.timer);
    this.pending.delete(rid);
    const result = frame['result'];
    const error = frame['error'];
    if (frame['outcome'] === 'result' && isObject(result)) {
      p.resolve({ outcome: 'result', result });
    } else if (
      frame['outcome'] === 'error' &&
      isObject(error) &&
      typeof error['code'] === 'number' &&
      typeof error['message'] === 'string'
    ) {
      p.resolve({
        outcome: 'error',
        error: {
          code: error['code'],
          message: error['message'],
          ...(error['data'] !== undefined && { data: error['data'] }),
        },
      });
    } else {
      p.resolve({ outcome: 'error', error: { code: -32603, message: 'The app returned an invalid result' } });
    }
  }

  /** @internal */
  sendFrame(frame: Frame): void {
    this.send(frame);
  }

  private send(frame: Frame): void {
    if (this.closed && frame.t !== 'bye') return;
    try {
      this.socket.send(JSON.stringify(frame));
    } catch {
      this.onClose();
    }
  }

  private log(level: 'info' | 'warn', e: Parameters<Logger>[1]): void {
    this.hub.options.logger(level, { installId: this.installId, ...e });
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export async function verifySignature(
  install: InstallRecord,
  sig: string,
  message: string,
): Promise<boolean> {
  try {
    const signature = b64urlDecode(sig);
    if (install.alg === 'ES256') {
      const key = await crypto.subtle.importKey(
        'jwk',
        install.publicKeyJwk,
        { name: 'ECDSA', namedCurve: 'P-256' },
        false,
        ['verify'],
      );
      return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, signature, utf8(message));
    }
    const key = await crypto.subtle.importKey('jwk', install.publicKeyJwk, { name: 'Ed25519' }, false, [
      'verify',
    ]);
    return await crypto.subtle.verify({ name: 'Ed25519' }, key, signature, utf8(message));
  } catch {
    return false;
  }
}

/** Accepts only public keys of the declared algorithm. */
export function validPublicJwk(alg: unknown, jwk: unknown): jwk is JsonWebKey {
  if (!isObject(jwk) || 'd' in jwk) return false;
  const b64 = (v: unknown) => typeof v === 'string' && /^[A-Za-z0-9_-]{43}$/.test(v);
  if (alg === 'ES256') return jwk['kty'] === 'EC' && jwk['crv'] === 'P-256' && b64(jwk['x']) && b64(jwk['y']);
  if (alg === 'EdDSA') return jwk['kty'] === 'OKP' && jwk['crv'] === 'Ed25519' && b64(jwk['x']);
  return false;
}
