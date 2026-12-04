/**
 * Structured log events. The field set is closed on purpose: there is no place for request or response
 * content, so it cannot be logged by accident (spec: tunnel-protocol.md §9).
 */
export interface LogEvent {
  event: string;
  installId?: string;
  rid?: string;
  method?: string;
  tool?: string;
  status?: number;
  outcome?: string;
  era?: 'modern' | 'legacy';
  bytes?: number;
  ms?: number;
  code?: number | string;
  reason?: string;
  /** Coarse request shape from a fixed vocabulary; never a raw header value (see `requestShape`). */
  ua?: UserAgentClass;
  auth?: 'none' | 'bearer' | 'other';
  origin?: 'none' | 'own' | 'listed' | 'other';
}

export type UserAgentClass = 'none' | 'claude-user' | 'claude' | 'httpx' | 'curl' | 'browser' | 'other';

/**
 * Classifies a `User-Agent` into a fixed set, so logs show which kind of client called without
 * recording the header itself. Agent platforms use different agents for OAuth and for MCP calls
 * (Claude: an HTTP library for discovery and tokens, `Claude-User` for MCP), and CDN bot rules may
 * block one of them before the request reaches the gateway.
 */
export function userAgentClass(header: string | null | undefined): UserAgentClass {
  if (header === null || header === undefined || header.trim() === '') return 'none';
  const ua = header.toLowerCase();
  if (ua.includes('claude-user')) return 'claude-user';
  if (ua.includes('claude')) return 'claude';
  if (ua.includes('httpx')) return 'httpx';
  if (ua.startsWith('curl/')) return 'curl';
  if (ua.startsWith('mozilla/')) return 'browser';
  return 'other';
}

/** Whether an `Authorization` header is absent, a bearer, or anything else. Never the value. */
export function authClass(header: string | null | undefined): 'none' | 'bearer' | 'other' {
  if (header === null || header === undefined) return 'none';
  return /^bearer\s/i.test(header) ? 'bearer' : 'other';
}

export type Logger = (level: 'debug' | 'info' | 'warn' | 'error', e: LogEvent) => void;

export const silentLogger: Logger = () => {};

export const jsonLogger =
  // eslint-disable-next-line no-console -- the default sink of the JSON logger is stdout
  (write: (line: string) => void = (l) => console.log(l)): Logger =>
    (level, e) =>
      write(JSON.stringify({ ts: new Date().toISOString(), level, ...e }));
