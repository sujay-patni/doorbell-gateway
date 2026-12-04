import {
  type Catalog,
  type CatalogTool,
  DEFAULT_DISCOVER_TTL_MS,
  DEFAULT_LIST_TTL_MS,
  expandScopes,
  matchesTemplate,
} from './catalog.ts';
import type { Logger } from './log.ts';
import type { Storage } from './storage.ts';
import type { CallGrant, CallOutcome, GatewayTunnel } from './tunnel.ts';
import type { WakeHandler } from './wake/dispatcher.ts';

/** MCP revisions the gateway speaks. Modern = stateless per-request metadata; legacy = `initialize` handshake. */
export const MODERN = '2026-07-28';
export const LEGACY = ['2025-11-25', '2025-06-18', '2025-03-26'] as const;
export const SUPPORTED = [MODERN, ...LEGACY];

const META = 'io.modelcontextprotocol/';
export const META_PREFIX = 'io.github.doorbell-mcp/';
export const MAX_BODY_BYTES = 1024 * 1024;
const STATUS_TOOL = 'doorbell_status';

export interface McpEdgeOptions {
  hub: GatewayTunnel;
  storage: Storage;
  logger: Logger;
  /** How long a call waits for the app to connect (or wake) before answering "unavailable". */
  wakeHoldMs: number;
  /** Asks a configured app to open the tunnel. */
  wake?: WakeHandler;
  /** Decides whether a browser Origin may call the MCP endpoint. Default: no Origin is allowed. */
  originAllowed?: (origin: string) => boolean;
}

type Json = Record<string, unknown>;
type Era = { modern: true; version: typeof MODERN } | { modern: false; version: string };

const JSON_HEADERS = { 'content-type': 'application/json' };

/**
 * Handles one POST to `/i/<installId>/mcp` after the caller was authenticated as `grant`.
 * Discovery and lists come from the cached catalog; tool calls and resource reads go through the tunnel.
 */
export async function handleMcp(
  opts: McpEdgeOptions,
  installId: string,
  request: Request,
  grant: CallGrant,
): Promise<Response> {
  const started = Date.now();
  let method: string | undefined;
  let tool: string | undefined;
  let era: 'modern' | 'legacy' | undefined;
  const respond = (status: number, body?: Json, headers: Record<string, string> = JSON_HEADERS) => {
    opts.logger('info', {
      event: 'mcp.request',
      installId,
      status,
      ...(method !== undefined && { method }),
      ...(tool !== undefined && { tool }),
      ...(era !== undefined && { era }),
      ms: Date.now() - started,
    });
    return new Response(body === undefined ? null : JSON.stringify(body), {
      status,
      headers: body ? headers : {},
    });
  };
  const error = (status: number, id: unknown, code: number, message: string, data?: unknown) =>
    respond(status, {
      jsonrpc: '2.0',
      ...(id !== undefined && { id }),
      error: { code, message, ...(data !== undefined && { data }) },
    });

  if (request.method !== 'POST') return respond(405, undefined, { allow: 'POST' });
  const origin = request.headers.get('origin');
  if (origin !== null && !(opts.originAllowed?.(origin) ?? false)) {
    return error(403, undefined, -32600, 'Origin not allowed');
  }

  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) return error(413, undefined, -32600, 'Request too large');
  let decoded: unknown;
  try {
    decoded = JSON.parse(text);
  } catch {
    return error(400, undefined, -32700, 'Parse error');
  }
  if (Array.isArray(decoded)) return error(400, undefined, -32600, 'Batch requests are not supported');
  if (
    !isObject(decoded) ||
    decoded['jsonrpc'] !== '2.0' ||
    typeof decoded['method'] !== 'string' ||
    ('id' in decoded && typeof decoded['id'] !== 'string' && !Number.isInteger(decoded['id']))
  ) {
    return error(400, undefined, -32600, 'Invalid request');
  }
  method = decoded['method'] as string;
  const id = decoded['id'];
  const isNotification = !('id' in decoded);
  if ('params' in decoded && !isObject(decoded['params']))
    return error(400, id, -32602, 'Params must be an object');
  const params = (decoded['params'] as Json | undefined) ?? {};
  if ('_meta' in params && !isObject(params['_meta']))
    return error(400, id, -32602, 'Metadata must be an object');
  const meta = (params['_meta'] as Json | undefined) ?? {};
  const bodyVersion = meta[`${META}protocolVersion`];
  const headerVersion = request.headers.get('mcp-protocol-version');

  const stored = await opts.storage.getCatalog(installId);
  const catalog = stored?.catalog;

  // ---- Legacy era (2025-03-26 … 2025-11-25): initialize handshake, no session id minted. ----
  if (bodyVersion === undefined && headerVersion !== MODERN) {
    era = 'legacy';
    if (method === 'initialize') {
      const requested = params['protocolVersion'];
      if (
        isNotification ||
        typeof requested !== 'string' ||
        !isObject(params['capabilities']) ||
        !validImpl(params['clientInfo'])
      ) {
        return error(400, id, -32602, 'Invalid initialization parameters');
      }
      const chosen = (LEGACY as readonly string[]).includes(requested) ? requested : LEGACY[0];
      return respond(200, rpcResult(id, initializeResult(catalog, chosen)));
    }
    const version = headerVersion ?? '2025-03-26';
    if (!(LEGACY as readonly string[]).includes(version)) return unsupported(id, version);
    if (isNotification) return respond(202);
    return dispatch({ modern: false, version });
  }

  // ---- 2026-07-28: every request carries its version and capabilities; headers mirror the body. ----
  era = 'modern';
  if (
    typeof bodyVersion !== 'string' ||
    !isObject(meta[`${META}clientCapabilities`]) ||
    (`${META}clientInfo` in meta && !validImpl(meta[`${META}clientInfo`]))
  ) {
    return error(400, id, -32602, 'Missing or invalid request metadata');
  }
  const nameSource = method === 'resources/read' ? params['uri'] : params['name'];
  const needsName = method === 'tools/call' || method === 'resources/read' || method === 'prompts/get';
  if (
    headerVersion !== bodyVersion ||
    request.headers.get('mcp-method') !== method ||
    (needsName &&
      (typeof nameSource !== 'string' || decodeHeader(request.headers.get('mcp-name')) !== nameSource))
  ) {
    return error(400, id, -32020, 'Header mismatch');
  }
  if (bodyVersion !== MODERN) return unsupported(id, bodyVersion);
  if (isNotification) return respond(202);
  return dispatch({ modern: true, version: MODERN });

  function unsupported(rid: unknown, requested: string) {
    return error(400, rid, -32022, 'Unsupported protocol version', { supported: SUPPORTED, requested });
  }

  async function dispatch(e: Era): Promise<Response> {
    const ok = (result: Json) => respond(200, rpcResult(id, wrap(e, catalog, result)));
    const invalid = (message: string) => error(e.modern ? 400 : 200, id, -32602, message);
    const scopes = catalog ? grantScopes(catalog, grant) : new Set<string>();
    const listTtl = catalog?.cache?.listTtlMs ?? DEFAULT_LIST_TTL_MS;
    const cacheable = (r: Json) => (e.modern ? { ...r, ttlMs: listTtl, cacheScope: 'private' } : r);

    switch (method) {
      case 'ping':
        if (e.modern) break;
        return ok({});
      case 'server/discover':
        return ok({
          supportedVersions: SUPPORTED,
          capabilities: capabilities(catalog),
          ...(catalog?.app.instructions !== undefined && { instructions: catalog.app.instructions }),
          ttlMs: catalog?.cache?.discoverTtlMs ?? DEFAULT_DISCOVER_TTL_MS,
          cacheScope: 'private',
        });
      case 'tools/list': {
        const tools = catalog
          ? catalog.tools.filter((t) => scopes.has(t.scope)).map((t) => toolJson(t, e))
          : [statusTool()];
        return ok(cacheable({ tools }));
      }
      case 'resources/list':
        return ok(
          cacheable({
            resources: (catalog?.resources ?? [])
              .filter((r) => scopes.has(r.scope))
              .map(({ scope, ...r }) => ({ ...r, _meta: { [`${META_PREFIX}scope`]: scope } })),
          }),
        );
      case 'resources/templates/list':
        return ok(
          cacheable({
            resourceTemplates: (catalog?.resourceTemplates ?? [])
              .filter((r) => scopes.has(r.scope))
              .map(({ scope, ...r }) => ({ ...r, _meta: { [`${META_PREFIX}scope`]: scope } })),
          }),
        );
      case 'tools/call': {
        const name = params['name'];
        if (typeof name !== 'string') return invalid('Tool name must be a string');
        tool = name;
        if ('arguments' in params && params['arguments'] !== undefined && !isObject(params['arguments'])) {
          return invalid('Arguments must be an object');
        }
        if (!catalog) {
          if (name === STATUS_TOOL) return ok(toolText(notSetUpText));
          return invalid(`Unknown tool: ${name}`);
        }
        const spec = catalog.tools.find((t) => t.name === name);
        if (!spec || !scopes.has(spec.scope)) return invalid(`Unknown tool: ${name}`);
        const outcome = await forward(e, 'tools/call', name);
        if (outcome.outcome === 'unavailable') return ok(toolText(unavailableText(outcome.reason), true));
        if (outcome.outcome === 'error')
          return error(200, id, outcome.error.code, outcome.error.message, outcome.error.data);
        return ok(stripForVersion(e, outcome.result));
      }
      case 'resources/read': {
        const uri = params['uri'];
        if (typeof uri !== 'string') return invalid('Resource URI must be a string');
        tool = 'resource';
        const allowed =
          catalog &&
          ((catalog.resources ?? []).some((r) => r.uri === uri && scopes.has(r.scope)) ||
            (catalog.resourceTemplates ?? []).some(
              (t) => scopes.has(t.scope) && matchesTemplate(t.uriTemplate, uri),
            ));
        if (!allowed) return invalid('Resource not found');
        const outcome = await forward(e, 'resources/read', uri);
        if (outcome.outcome === 'unavailable') {
          return error(200, id, -32001, unavailableText(outcome.reason), { reason: outcome.reason });
        }
        if (outcome.outcome === 'error')
          return error(200, id, outcome.error.code, outcome.error.message, outcome.error.data);
        return ok(e.modern ? { ttlMs: 0, cacheScope: 'private', ...outcome.result } : outcome.result);
      }
    }
    return error(e.modern ? 404 : 200, id, -32601, `Method not found: ${method}`);
  }

  async function forward(e: Era, m: 'tools/call' | 'resources/read', name: string): Promise<CallOutcome> {
    const signal = request.signal;
    if (!(await opts.hub.isConnected(installId))) {
      if (!(await waitForWake(opts, installId, signal))) {
        return { outcome: 'unavailable', reason: signal.aborted ? 'cancelled' : 'not_connected' };
      }
    }
    const clientInfo = meta[`${META}clientInfo`];
    const forwardedMeta = Object.fromEntries(Object.entries(meta).filter(([k]) => !k.startsWith(META)));
    const { _meta: _ignored, ...rest } = params;
    return opts.hub.call(
      installId,
      {
        grant,
        deadline: Date.now() + opts.hub.limits.callTimeoutMs,
        mcp: {
          protocolVersion: e.version,
          method: m,
          name,
          params: Object.keys(forwardedMeta).length > 0 ? { ...rest, _meta: forwardedMeta } : rest,
          ...(validImpl(clientInfo) && {
            clientInfo: { name: clientInfo['name'], version: clientInfo['version'] },
          }),
        },
      },
      signal,
    );
  }
}

/** Start the provider and tunnel wait together; provider I/O never extends the hold. */
async function waitForWake(opts: McpEdgeOptions, installId: string, caller: AbortSignal): Promise<boolean> {
  const hold = Math.min(15_000, Math.max(0, opts.wakeHoldMs));
  if (caller.aborted || hold === 0) return false;
  const controller = new AbortController();
  const signal = AbortSignal.any([caller, controller.signal]);
  const timer = setTimeout(() => controller.abort(), hold);
  let finish!: (value: boolean) => void;
  const stopped = new Promise<boolean>((resolve) => (finish = resolve));
  const onAbort = () => finish(false);
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    const wait = opts.hub.waitForConnection(installId, hold, signal);
    const wake = opts.wake;
    if (wake)
      void Promise.resolve()
        .then(() => wake(installId, signal))
        .catch(() => undefined);
    return await Promise.race([wait, stopped]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
    controller.abort();
  }
}

function grantScopes(catalog: Catalog, grant: CallGrant): Set<string> {
  // `*` exists only for development tokens (M1); OAuth grants (M2) always list scopes.
  if (grant.scopes.includes('*')) return new Set(catalog.scopes.map((s) => s.id));
  return expandScopes(catalog, grant.scopes);
}

function capabilities(catalog: Catalog | undefined): Json {
  const caps: Json = { tools: { listChanged: false } };
  if (catalog && ((catalog.resources?.length ?? 0) > 0 || (catalog.resourceTemplates?.length ?? 0) > 0)) {
    caps['resources'] = { listChanged: false, subscribe: false };
  }
  return caps;
}

function serverInfo(catalog: Catalog | undefined): Json {
  return catalog
    ? { name: catalog.app.id, version: catalog.app.version, title: catalog.app.title ?? catalog.app.name }
    : { name: 'doorbell', version: '0.1.0', title: 'Doorbell (app not connected yet)' };
}

function initializeResult(catalog: Catalog | undefined, version: string): Json {
  return {
    protocolVersion: version,
    capabilities: capabilities(catalog),
    serverInfo: serverInfo(catalog),
    ...(catalog?.app.instructions !== undefined && { instructions: catalog.app.instructions }),
  };
}

function wrap(e: Era, catalog: Catalog | undefined, result: Json): Json {
  if (!e.modern) return result;
  const meta = isObject(result['_meta']) ? result['_meta'] : {};
  return {
    resultType: 'complete',
    ...result,
    _meta: { ...meta, [`${META}serverInfo`]: serverInfo(catalog) },
  };
}

function toolJson(t: CatalogTool, e: Era): Json {
  return {
    name: t.name,
    ...(t.title !== undefined && { title: t.title }),
    description: t.description,
    inputSchema: t.inputSchema,
    ...(e.version !== '2025-03-26' && t.outputSchema && { outputSchema: t.outputSchema }),
    annotations: { ...(t.title !== undefined && { title: t.title }), ...t.annotations },
    _meta: {
      [`${META_PREFIX}scope`]: t.scope,
      [`${META_PREFIX}approval`]: t.approval ?? 'none',
      ...(t.paging && { [`${META_PREFIX}maxPageSize`]: t.paging.maxPageSize }),
    },
  };
}

function statusTool(): Json {
  return {
    name: STATUS_TOOL,
    title: 'Connection status',
    description: 'Explains why this connector has no tools yet.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  };
}

const notSetUpText =
  'This connector is registered but the app has not connected yet. Open the app on the phone once to finish setup, then reconnect.';

function unavailableText(reason: string): string {
  return reason === 'deadline'
    ? 'The app did not answer in time. Try again in a moment.'
    : 'The app is not reachable right now. Open it on the phone and try again.';
}

function toolText(text: string, isError = false): Json {
  return { content: [{ type: 'text', text }], isError };
}

function stripForVersion(e: Era, result: Json): Json {
  if (e.version !== '2025-03-26' || !('structuredContent' in result)) return result;
  const { structuredContent: _s, ...rest } = result;
  return rest;
}

function rpcResult(id: unknown, result: Json): Json {
  return { jsonrpc: '2.0', id, result };
}

function isObject(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function validImpl(v: unknown): v is { name: string; version: string } {
  return isObject(v) && typeof v['name'] === 'string' && typeof v['version'] === 'string';
}

/** Decodes the Streamable HTTP binding's `=?base64?…?=` form; rejects values that are not plain ASCII. */
export function decodeHeader(value: string | null): string | null {
  if (value === null) return null;
  if (value.startsWith('=?base64?') && value.endsWith('?=')) {
    try {
      const binary = atob(value.slice(9, -2));
      return new TextDecoder('utf-8', { fatal: true }).decode(
        Uint8Array.from(binary, (c) => c.charCodeAt(0)),
      );
    } catch {
      return null;
    }
  }
  if (value.trim() !== value || [...value].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) > 0x7e))
    return null;
  return value;
}
