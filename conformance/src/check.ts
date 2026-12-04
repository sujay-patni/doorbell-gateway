import { Ajv2020 } from 'ajv/dist/2020.js';
import { checkCatalog, type CatalogProblem } from '@doorbell-mcp/gateway-core';

/**
 * App Contract checks C1–C7 (shared with the gateway) plus a compile check of every tool's input and output
 * schema against JSON Schema 2020-12, which the gateway does not do at runtime.
 */
export function checkAppCatalog(value: unknown): CatalogProblem[] {
  const { catalog, problems } = checkCatalog(value);
  if (!catalog) return problems;
  const ajv = new Ajv2020({ strict: false, validateFormats: false });
  catalog.tools.forEach((t, i) => {
    for (const key of ['inputSchema', 'outputSchema'] as const) {
      const schema = t[key];
      if (!schema) continue;
      try {
        ajv.compile(schema);
      } catch (e) {
        problems.push({
          path: `/tools/${i}/${key}`,
          message: `Not a valid JSON Schema: ${(e as Error).message}`,
          severity: 'error',
        });
      }
    }
  });
  return problems;
}
