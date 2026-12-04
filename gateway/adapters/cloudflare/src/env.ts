import type { GatewayRegistry } from './registry.ts';
import type { InstallHub } from './install-hub.ts';

export interface Env {
  GATEWAY_REGISTRY: DurableObjectNamespace<GatewayRegistry>;
  INSTALL_HUBS: DurableObjectNamespace<InstallHub>;
  PUBLIC_URL: string;
  PAIRING_STORAGE_KEY: string;
  DOORBELL_WAKE_CONFIG?: string;
  ADMIN_SECRET?: string;
  REGISTRATION?: 'open' | 'invite';
  REGISTRATION_APP_IDS?: string;
  ORIGIN_POLICY?: 'any' | 'allowlist';
  ALLOWED_ORIGINS?: string;
}

export const registry = (env: Env) => env.GATEWAY_REGISTRY.getByName('registry');
export const installHub = (env: Env, id: string) => env.INSTALL_HUBS.getByName(id);
export const installPath = (pathname: string) => /^\/t\/([A-Za-z0-9_-]{8,64})$/.exec(pathname)?.[1];
