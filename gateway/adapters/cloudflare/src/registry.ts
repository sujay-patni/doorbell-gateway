import { DurableObject } from 'cloudflare:workers';
import {
  createGateway,
  DEFAULT_LIMITS,
  jsonLogger,
  randomId,
  wakeOptionsFromConfig,
  type CallOutcome,
  type Frame,
  type Gateway,
  type GatewayTunnel,
  type StoredCatalog,
  type TunnelHandlers,
} from '@doorbell-mcp/gateway-core';
import { installHub, type Env } from './env.ts';
import { DurablePairingStore, registryKeys } from './pairing-store.ts';
import { DurableRegistrationState } from './registration-state.ts';
import { DurableSqliteStorage } from './sqlite-storage.ts';

const SWEEP_INTERVAL_MS = 60 * 60_000;

/** Owns gateway HTTP state and durable registration, catalog and OAuth records. */
export class GatewayRegistry extends DurableObject<Env> {
  private readonly storage: DurableSqliteStorage;
  private readonly tunnel: GatewayTunnel;
  private readonly gateway: Gateway;
  private readonly pairings: DurablePairingStore;
  private readonly registration: DurableRegistrationState;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    if (!env.PAIRING_STORAGE_KEY) throw new Error('PAIRING_STORAGE_KEY is required');
    const keys = registryKeys(env.PAIRING_STORAGE_KEY);
    this.storage = new DurableSqliteStorage(ctx.storage);
    this.pairings = new DurablePairingStore(ctx.storage, keys.pairing);
    this.registration = new DurableRegistrationState(ctx.storage, keys.registration);
    const hub = (id: string) => installHub(env, id);
    this.tunnel = {
      limits: DEFAULT_LIMITS,
      isConnected: (id) =>
        hub(id)
          .isConnected(id)
          .catch(() => false),
      acceptUntil: (id) =>
        hub(id)
          .acceptUntil(id)
          .catch(() => 0),
      send: (id, frame) =>
        hub(id)
          .send(id, JSON.stringify(frame))
          .catch(() => false),
      waitForConnection: (id, ms, signal) => {
        if (signal?.aborted) return Promise.resolve(false);
        const actor = hub(id);
        const operation = randomId('op');
        return this.abortable(
          actor.waitForConnection(id, Date.now() + ms, operation),
          () => actor.cancel(operation),
          signal,
        ).catch(() => false);
      },
      call: async (id, request, signal): Promise<CallOutcome> => {
        if (signal?.aborted) return { outcome: 'unavailable', reason: 'cancelled' };
        const actor = hub(id);
        const operation = randomId('op');
        try {
          const result = await this.abortable(
            actor.call(id, JSON.stringify(request), operation),
            () => actor.cancel(operation),
            signal,
          );
          return JSON.parse(result) as CallOutcome;
        } catch {
          return { outcome: 'unavailable', reason: signal?.aborted ? 'cancelled' : 'disconnected' };
        }
      },
    };
    if (env.REGISTRATION !== undefined && env.REGISTRATION !== 'open' && env.REGISTRATION !== 'invite') {
      throw new Error('REGISTRATION must be open or invite');
    }
    if (env.ORIGIN_POLICY !== undefined && env.ORIGIN_POLICY !== 'any' && env.ORIGIN_POLICY !== 'allowlist') {
      throw new Error('ORIGIN_POLICY must be any or allowlist');
    }
    const logger = jsonLogger();
    this.gateway = createGateway({
      publicUrl: env.PUBLIC_URL,
      storage: this.storage,
      logger,
      ...wakeOptionsFromConfig(env.DOORBELL_WAKE_CONFIG, this.storage, logger),
      tunnel: this.tunnel,
      pairings: this.pairings,
      registrationState: this.registration,
      adminSecret: env.ADMIN_SECRET,
      registration: env.REGISTRATION,
      registrationAppIds: splitList(env.REGISTRATION_APP_IDS),
      originPolicy: env.ORIGIN_POLICY,
      allowedOrigins: splitList(env.ALLOWED_ORIGINS),
      clientIp: (c) => c.req.header('cf-connecting-ip')?.trim() || undefined,
    });
    void ctx.blockConcurrencyWhile(async () => {
      if ((await ctx.storage.getAlarm()) === null) {
        await ctx.storage.setAlarm(Date.now() + SWEEP_INTERVAL_MS);
      }
    });
  }

  override async fetch(request: Request): Promise<Response> {
    return this.gateway.app.fetch(
      request as unknown as Parameters<Gateway['app']['fetch']>[0],
    ) as unknown as Response;
  }

  override async alarm(): Promise<void> {
    const now = Date.now();
    this.pairings.prune(now);
    this.registration.prune(now);
    await this.gateway.expireIdleInstalls();
    await this.ctx.storage.setAlarm(now + SWEEP_INTERVAL_MS);
  }

  private async abortable<T>(
    work: Promise<T>,
    cancel: () => Promise<void>,
    signal?: AbortSignal,
  ): Promise<T> {
    const abort = () => this.ctx.waitUntil(cancel().catch(() => undefined));
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    try {
      return await work;
    } finally {
      signal?.removeEventListener('abort', abort);
    }
  }

  getInstall(id: string) {
    return this.storage.getInstall(id);
  }

  touchInstall(id: string, at: number) {
    return this.storage.touchInstall(id, at);
  }

  async getCatalog(id: string): Promise<string | undefined> {
    const catalog = await this.storage.getCatalog(id);
    return catalog && JSON.stringify(catalog);
  }

  putCatalog(id: string, catalog: string) {
    return this.storage.putCatalog(id, JSON.parse(catalog) as StoredCatalog);
  }

  pairResult(id: string, frame: string) {
    return this.handlers.pairResult(id, JSON.parse(frame) as Frame);
  }

  grantSync(id: string, frame: string) {
    return this.handlers.grantSync(id, JSON.parse(frame) as Frame);
  }

  grantsHash(id: string) {
    return this.handlers.grantsHash(id);
  }

  private get handlers(): TunnelHandlers {
    return this.tunnel.handlers!;
  }
}

function splitList(value?: string): string[] | undefined {
  return value
    ?.split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}
