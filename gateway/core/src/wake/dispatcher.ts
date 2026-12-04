import type { Logger } from '../log.ts';
import type { Storage } from '../storage.ts';
import {
  fcmProvider,
  noWake,
  unifiedPushProvider,
  type FcmAppProfile,
  type VapidProfile,
  type WakeFetch,
  type WakeResult,
} from './providers.ts';
import { record, trustedPushEndpoint, type PushTarget } from './targets.ts';

export type WakeHandler = (installId: string, signal: AbortSignal) => Promise<WakeResult>;

type Recipient = PushTarget & { installId: string; appId: string };

export interface WakeConfig {
  fcmProfiles?: Record<string, FcmAppProfile>;
  unifiedPush?: { origins: string[]; vapid?: VapidProfile; enrollmentPrefixes?: string[] };
  enrollmentAppIds?: string[];
  recipients: Recipient[];
}

export interface WakeBudgetStorage extends Pick<Storage, 'getInstall' | 'getPushTarget'> {
  /** Atomically reserves one attempt, including in-flight deduplication across requests. */
  reserveWake(installId: string, now: number): Promise<boolean>;
}

export type PushEnrollmentPolicy = (appId: string, target: PushTarget | null) => boolean;

/** Unconfigured installations use None. */
export function wakeDispatcher(
  config: WakeConfig,
  storage: WakeBudgetStorage,
  options: { fetch?: WakeFetch; now?: () => number; logger?: Logger } = {},
): WakeHandler {
  return createWakeService(config, storage, options).wake;
}

export function createWakeService(
  config: WakeConfig,
  storage: WakeBudgetStorage,
  options: { fetch?: WakeFetch; now?: () => number; logger?: Logger } = {},
): { wake: WakeHandler; pushEnrollment: PushEnrollmentPolicy } {
  const recipients = new Map<string, Recipient>();
  for (const recipient of config.recipients) {
    if (recipients.has(recipient.installId)) throw new Error('Duplicate wake recipient');
    recipients.set(recipient.installId, recipient);
  }
  const fcm = new Map(
    Object.entries(config.fcmProfiles ?? {}).map(([appId, profile]) => [
      appId,
      fcmProvider(profile, options.fetch, options.now),
    ]),
  );
  const origins = new Set((config.unifiedPush?.origins ?? []).map(pushOrigin));
  const up =
    config.unifiedPush && unifiedPushProvider(origins, config.unifiedPush.vapid, options.fetch, options.now);
  const appIds = new Set(config.enrollmentAppIds ?? []);
  const prefixes = (config.unifiedPush?.enrollmentPrefixes ?? []).map((prefix) => {
    const url = trustedPushEndpoint(prefix, origins);
    if (
      !url ||
      url.origin + url.pathname !== prefix ||
      !/^\/(?:[a-zA-Z0-9_-]+\/)+$/.test(url.pathname) ||
      !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z][a-z0-9-]*$/.test(url.hostname) ||
      url.hostname.endsWith('.localhost')
    ) {
      throw new Error('Expected an allowlisted HTTPS push subscription prefix');
    }
    return prefix;
  });
  const pushEnrollment: PushEnrollmentPolicy = (appId, target) => {
    if (!appIds.has(appId)) return false;
    if (target === null) return true;
    if (target.provider === 'fcm') return fcm.has(appId);
    const url = trustedPushEndpoint(target.endpoint, origins);
    return (
      !!url &&
      url.origin + url.pathname === target.endpoint &&
      prefixes.some(
        (prefix) =>
          target.endpoint.startsWith(prefix) &&
          /^[a-zA-Z0-9._~-]+$/.test(target.endpoint.slice(prefix.length)),
      )
    );
  };
  const now = options.now ?? Date.now;
  const wake: WakeHandler = async (installId, signal) => {
    const defaultRecipient = recipients.get(installId);
    if (signal.aborted || (!defaultRecipient && appIds.size === 0)) return noWake.send(undefined, signal);
    const install = await storage.getInstall(installId);
    if (!install) return noWake.send(undefined, signal);
    const stored = await storage.getPushTarget(installId);
    let recipient: PushTarget | undefined;
    if (stored === undefined && defaultRecipient?.appId === install.appId) recipient = defaultRecipient;
    if (stored && pushEnrollment(install.appId, stored)) recipient = stored;
    if (!recipient) return noWake.send(undefined, signal);
    const profile = recipient.provider === 'fcm' ? fcm.get(install.appId) : up;
    if (!profile || signal.aborted || !(await storage.reserveWake(installId, now()))) {
      return noWake.send(undefined, signal);
    }
    if (signal.aborted) return noWake.send(undefined, signal);
    const result =
      recipient.provider === 'fcm'
        ? await fcm.get(install.appId)!.send(recipient.token, signal)
        : await up!.send(recipient, signal);
    options.logger?.('info', {
      event: 'wake.attempt',
      installId,
      reason: recipient.provider,
      outcome: result,
    });
    return result;
  };
  return { wake, pushEnrollment };
}

/** Environment value is optional. Configuration errors use one fixed message, never embedded values. */
export function wakeOptionsFromConfig(
  raw: string | undefined,
  storage: WakeBudgetStorage,
  logger?: Logger,
): ReturnType<typeof createWakeService> | undefined {
  if (!raw) return undefined;
  try {
    const value: unknown = JSON.parse(raw);
    if (!record(value) || !Array.isArray(value['recipients']) || !value['recipients'].every(isRecipient)) {
      throw new Error();
    }
    const profiles = value['fcmProfiles'];
    const unified = value['unifiedPush'];
    const enrolled = value['enrollmentAppIds'];
    if (
      (profiles !== undefined && (!record(profiles) || !Object.values(profiles).every(isFcm))) ||
      (unified !== undefined && !isUnifiedConfig(unified)) ||
      (enrolled !== undefined && !stringArray(enrolled))
    ) {
      throw new Error();
    }
    return createWakeService(value as unknown as WakeConfig, storage, { logger });
  } catch {
    throw new Error('Invalid DOORBELL_WAKE_CONFIG');
  }
}

export function wakeFromConfig(raw: string | undefined, storage: WakeBudgetStorage, logger?: Logger) {
  return wakeOptionsFromConfig(raw, storage, logger)?.wake;
}

function pushOrigin(value: string): string {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.origin !== value) throw new Error('Expected an HTTPS push origin');
  return url.origin;
}

function stringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isFcm(value: unknown): boolean {
  return (
    record(value) && ['projectId', 'clientEmail', 'privateKey'].every((key) => typeof value[key] === 'string')
  );
}

function isRecipient(value: unknown): boolean {
  if (!record(value) || typeof value['installId'] !== 'string' || typeof value['appId'] !== 'string')
    return false;
  if (value['provider'] === 'fcm') return typeof value['token'] === 'string' && value['token'].length > 0;
  return (
    value['provider'] === 'unifiedpush' &&
    ['endpoint', 'p256dh', 'auth'].every((key) => typeof value[key] === 'string' && value[key].length > 0)
  );
}

function isUnifiedConfig(value: unknown): boolean {
  if (
    !record(value) ||
    !stringArray(value['origins']) ||
    (value['enrollmentPrefixes'] !== undefined && !stringArray(value['enrollmentPrefixes']))
  )
    return false;
  const vapid = value['vapid'];
  return (
    vapid === undefined ||
    (record(vapid) && record(vapid['privateKey']) && typeof vapid['subject'] === 'string')
  );
}
