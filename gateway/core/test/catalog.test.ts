import { describe, expect, it } from 'vitest';
import { canonicalJson, catalogHash, checkCatalog, expandScopes, matchesTemplate } from '../src/index.ts';
import { echoCatalog, echoCatalogHash } from './helpers.ts';

const clone = <T>(v: T): T => structuredClone(v);

describe('canonicalJson (RFC 8785)', () => {
  it('sorts keys by UTF-16 code units and drops whitespace', () => {
    expect(canonicalJson({ b: 1, a: [true, null, 'x'], '€': 0, '\u0080': 1 })).toBe(
      '{"a":[true,null,"x"],"b":1,"\u0080":1,"€":0}',
    );
  });

  it('serialises numbers like ECMAScript', () => {
    expect(canonicalJson([1, 1.5, 1e21, -0, 0.000001])).toBe('[1,1.5,1e+21,0,0.000001]');
  });
});

describe('catalog', () => {
  it('accepts the echo catalog with only the C6 warning', () => {
    const { catalog, problems } = checkCatalog(echoCatalog);
    expect(catalog).toBeDefined();
    expect(problems.map((p) => p.severity)).toEqual(['warning']);
    expect(problems[0]!.path).toBe('/tools/6/approval');
  });

  it('hashes exactly like the Dart SDK (cross-language JCS fixture)', async () => {
    expect(await catalogHash(echoCatalog)).toBe(echoCatalogHash);
  });

  it('rejects schema violations', () => {
    const bad = clone(echoCatalog) as unknown as Record<string, unknown>;
    delete bad['scopes'];
    expect(checkCatalog(bad).catalog).toBeUndefined();
  });

  it('C1: duplicate tool names', () => {
    const c = clone(echoCatalog);
    c.tools.push(clone(c.tools[0]!));
    expect(checkCatalog(c).problems.some((p) => p.message.includes('(C1)'))).toBe(true);
  });

  it('C2: unknown scope', () => {
    const c = clone(echoCatalog);
    c.tools[0]!.scope = 'echo:missing';
    expect(checkCatalog(c).problems.some((p) => p.message.includes('(C2)'))).toBe(true);
  });

  it('C3: rejects x-mcp-header until the gateway validates Mcp-Param headers', () => {
    const c = clone(echoCatalog);
    c.tools[0]!.inputSchema = {
      type: 'object',
      properties: { region: { type: 'string', 'x-mcp-header': 'Region' } },
    };
    expect(checkCatalog(c).problems.some((p) => p.message.includes('x-mcp-header'))).toBe(true);
  });

  it('C4: read-only and destructive', () => {
    const c = clone(echoCatalog);
    c.tools[0]!.annotations.destructiveHint = true;
    expect(checkCatalog(c).problems.some((p) => p.message.includes('(C4)'))).toBe(true);
  });

  it('C5: list tools need paging and a bounded limit', () => {
    const c = clone(echoCatalog);
    const list = c.tools.find((t) => t.name === 'list_items')!;
    delete list.paging;
    expect(checkCatalog(c).problems.some((p) => p.message.includes('(C5)'))).toBe(true);
    const d = clone(echoCatalog);
    (
      d.tools.find((t) => t.name === 'list_items')!.inputSchema['properties'] as Record<
        string,
        Record<string, unknown>
      >
    )['limit']!['maximum'] = 500;
    expect(checkCatalog(d).problems.some((p) => p.message.includes('(C5)'))).toBe(true);
  });

  it('C7: size limit', () => {
    const c = clone(echoCatalog);
    for (let i = 0; i < 120; i++)
      c.tools.push({ ...clone(c.tools[0]!), name: `t${i}`, description: 'x'.repeat(2048) });
    for (const t of c.tools) t.inputSchema = { type: 'object', description: 'y'.repeat(4000) };
    expect(checkCatalog(c).problems.some((p) => p.message.includes('(C7)'))).toBe(true);
  });

  it('expands implied scopes', () => {
    expect([...expandScopes(echoCatalog, ['echo:write'])].sort()).toEqual(['echo:read', 'echo:write']);
    expect([...expandScopes(echoCatalog, ['echo:read'])]).toEqual(['echo:read']);
  });

  it('matches level-1 URI templates and escapes literal parts', () => {
    expect(matchesTemplate('echo://item/{id}', 'echo://item/item-7')).toBe(true);
    expect(matchesTemplate('echo://item/{id}', 'echo://item/a/b')).toBe(false);
    expect(matchesTemplate('a.b/{x}', 'aXb/1')).toBe(false);
  });
});
