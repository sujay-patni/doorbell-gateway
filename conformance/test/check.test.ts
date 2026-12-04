import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { checkAppCatalog } from '../src/check.ts';

const echo = JSON.parse(
  readFileSync(new URL('../../spec/fixtures/echo-catalog.json', import.meta.url), 'utf8'),
);

describe('doorbell-conformance check', () => {
  it('passes the echo catalog with one warning', () => {
    const problems = checkAppCatalog(echo);
    expect(problems.filter((p) => p.severity === 'error')).toEqual([]);
    expect(problems).toHaveLength(1);
  });

  it('reports schemas that do not compile', () => {
    const bad = structuredClone(echo);
    bad.tools[0].inputSchema = { type: 'object', properties: { x: { type: 'nonsense' } } };
    expect(checkAppCatalog(bad).some((p) => p.path === '/tools/0/inputSchema')).toBe(true);
  });
});
