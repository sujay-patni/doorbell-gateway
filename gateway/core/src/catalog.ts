import { Validator } from '@cfworker/json-schema';
import catalogSchema from '../../../spec/catalog.schema.json' with { type: 'json' };
import { canonicalJson, sha256Hex, utf8 } from './encoding.ts';

export interface ToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export interface CatalogTool {
  name: string;
  title?: string;
  description: string;
  scope: string;
  inputSchema: Record<string, unknown>;
  /** Absent only for tools that return content blocks without structured data. */
  outputSchema?: Record<string, unknown>;
  annotations: ToolAnnotations;
  approval?: 'none' | 'onDevice';
  paging?: { maxPageSize: number };
}

export interface CatalogResource {
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
  scope: string;
}

export interface CatalogResourceTemplate {
  uriTemplate: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
  scope: string;
}

export interface Catalog {
  catalogVersion: 1;
  app: {
    id: string;
    name: string;
    version: string;
    title?: string;
    instructions?: string;
    websiteUrl?: string;
    iconUrl?: string;
  };
  scopes: { id: string; title: string; description: string; implies?: string[] }[];
  tools: CatalogTool[];
  resources?: CatalogResource[];
  resourceTemplates?: CatalogResourceTemplate[];
  cache?: { discoverTtlMs?: number; listTtlMs?: number };
}

export interface CatalogProblem {
  path: string;
  message: string;
  severity: 'error' | 'warning';
}

export const MAX_CATALOG_BYTES = 512 * 1024;
export const DEFAULT_DISCOVER_TTL_MS = 3_600_000;
export const DEFAULT_LIST_TTL_MS = 300_000;

const validator = new Validator(catalogSchema as object, '2020-12', false);

/** Checks the schema and rules C1–C7 of the App Contract. Warnings do not make a catalog invalid. */
export function checkCatalog(value: unknown): { catalog?: Catalog; problems: CatalogProblem[] } {
  const problems: CatalogProblem[] = [];
  const result = validator.validate(value);
  if (!result.valid) {
    for (const e of result.errors) {
      // @cfworker/json-schema reports the failing keyword chain; keep leaf errors only for readability.
      if (e.keyword === 'properties' || e.keyword === 'items' || e.keyword === '$ref') continue;
      problems.push({ path: e.instanceLocation.replace(/^#/, ''), message: e.error, severity: 'error' });
    }
    if (problems.length === 0)
      problems.push({ path: '', message: 'Catalog does not match the schema', severity: 'error' });
    return { problems };
  }
  const catalog = value as Catalog;
  const scopeIds = new Set(catalog.scopes.map((s) => s.id));
  const seen = new Set<string>();

  catalog.scopes.forEach((s, i) => {
    if (seen.has(s.id)) problems.push(err(`/scopes/${i}/id`, `Duplicate scope "${s.id}"`));
    seen.add(s.id);
    s.implies?.forEach((id, j) => {
      if (!scopeIds.has(id)) problems.push(err(`/scopes/${i}/implies/${j}`, `Unknown scope "${id}"`));
    });
  });

  const toolNames = new Set<string>();
  catalog.tools.forEach((t, i) => {
    const at = `/tools/${i}`;
    if (toolNames.has(t.name)) problems.push(err(`${at}/name`, `Duplicate tool name "${t.name}" (C1)`));
    toolNames.add(t.name);
    if (!scopeIds.has(t.scope)) problems.push(err(`${at}/scope`, `Unknown scope "${t.scope}" (C2)`));
    if (t.annotations.readOnlyHint && t.annotations.destructiveHint) {
      problems.push(err(`${at}/annotations`, 'A read-only tool cannot be destructive (C4)'));
    }
    if (JSON.stringify(t.inputSchema).includes('"x-mcp-header"')) {
      problems.push(
        err(`${at}/inputSchema`, 'x-mcp-header (SEP-2243) is not supported by tunnel/1 yet (C3)'),
      );
    }
    if (!t.outputSchema) {
      problems.push({
        path: `${at}/outputSchema`,
        message: 'No outputSchema: the tool returns unstructured content only (C3)',
        severity: 'warning',
      });
    }
    if (t.annotations.readOnlyHint && t.outputSchema && returnsList(t.outputSchema)) {
      if (!t.paging) {
        problems.push(err(`${at}/paging`, 'List tools must declare paging.maxPageSize (C5)'));
      } else {
        const limit = property(t.inputSchema, 'limit');
        const max = typeof limit?.['maximum'] === 'number' ? limit['maximum'] : undefined;
        if (max === undefined || max > t.paging.maxPageSize) {
          problems.push(
            err(
              `${at}/inputSchema`,
              'List tools need a "limit" property with maximum ≤ paging.maxPageSize (C5)',
            ),
          );
        }
      }
    }
    if (!t.annotations.readOnlyHint && (t.approval ?? 'none') === 'none') {
      problems.push({
        path: `${at}/approval`,
        message: 'Write tool without on-device approval (C6)',
        severity: 'warning',
      });
    }
  });

  const uris = new Set<string>();
  catalog.resources?.forEach((r, i) => {
    if (uris.has(r.uri)) problems.push(err(`/resources/${i}/uri`, `Duplicate resource URI (C1)`));
    uris.add(r.uri);
    if (!scopeIds.has(r.scope))
      problems.push(err(`/resources/${i}/scope`, `Unknown scope "${r.scope}" (C2)`));
  });
  catalog.resourceTemplates?.forEach((r, i) => {
    if (!scopeIds.has(r.scope)) {
      problems.push(err(`/resourceTemplates/${i}/scope`, `Unknown scope "${r.scope}" (C2)`));
    }
  });

  if (utf8(canonicalJson(catalog)).length > MAX_CATALOG_BYTES) {
    problems.push(err('', `Catalog is larger than ${MAX_CATALOG_BYTES} bytes (C7)`));
  }
  return problems.some((p) => p.severity === 'error') ? { problems } : { catalog, problems };
}

function err(path: string, message: string): CatalogProblem {
  return { path, message, severity: 'error' };
}

function property(schema: Record<string, unknown>, name: string): Record<string, unknown> | undefined {
  const props = schema['properties'];
  if (typeof props !== 'object' || props === null) return undefined;
  const p = (props as Record<string, unknown>)[name];
  return typeof p === 'object' && p !== null ? (p as Record<string, unknown>) : undefined;
}

function returnsList(outputSchema: Record<string, unknown>): boolean {
  const props = outputSchema['properties'];
  if (typeof props !== 'object' || props === null) return false;
  return Object.values(props).some(
    (p) => typeof p === 'object' && p !== null && (p as Record<string, unknown>)['type'] === 'array',
  );
}

export async function catalogHash(catalog: unknown): Promise<string> {
  return `sha256:${await sha256Hex(canonicalJson(catalog))}`;
}

/** All scopes a grant covers, following `implies`. */
export function expandScopes(catalog: Catalog, granted: readonly string[]): Set<string> {
  const byId = new Map(catalog.scopes.map((s) => [s.id, s]));
  const out = new Set<string>();
  const stack = [...granted];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (out.has(id)) continue;
    out.add(id);
    for (const implied of byId.get(id)?.implies ?? []) stack.push(implied);
  }
  return out;
}

/** Matches a URI against an RFC 6570 level-1 template (`{var}` matches one path segment or more text). */
export function matchesTemplate(template: string, uri: string): boolean {
  const pattern = template
    .split(/(\{[^}]+\})/)
    .map((part) => (part.startsWith('{') ? '[^/?#]+' : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    .join('');
  return new RegExp(`^${pattern}$`).test(uri);
}
