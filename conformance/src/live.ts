import { Ajv2020 } from 'ajv/dist/2020.js';

/**
 * Drives a running app through a gateway connector URL and checks the App Contract rules that can be
 * observed from outside (H2, H3, H4, H6). Calls **read-only tools only**; write tools are never invoked.
 */
export interface LiveCheck {
  id: string;
  tool?: string;
  status: 'pass' | 'warn' | 'fail';
  message: string;
}

export interface LiveOptions {
  url: string;
  token: string;
  /** Claude's documented tool-result limit on claude.ai (~150,000 characters). */
  maxResultChars?: number;
  fetch?: typeof fetch;
}

// Responses are untrusted JSON probed field by field; `any` keeps the probing readable.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;
const META = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': {},
  'io.modelcontextprotocol/clientInfo': { name: 'doorbell-conformance', version: '0.1.0' },
};
const PROBE = '__doorbell_probe__';

export async function runLiveChecks(opts: LiveOptions): Promise<LiveCheck[]> {
  const f = opts.fetch ?? fetch;
  const maxChars = opts.maxResultChars ?? 150_000;
  const checks: LiveCheck[] = [];
  const ajv = new Ajv2020({ strict: false, validateFormats: false });

  async function rpc(
    method: string,
    params: Json = {},
  ): Promise<{ status: number; body: Json; text: string }> {
    const name = method === 'resources/read' ? params['uri'] : params['name'];
    const res = await f(opts.url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${opts.token}`,
        'content-type': 'application/json',
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': method,
        ...(typeof name === 'string' && {
          'mcp-name': /^[\x21-\x7e]*$/.test(name) ? name : `=?base64?${btoa(name)}?=`,
        }),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: META } }),
    });
    const text = await res.text();
    return { status: res.status, text, body: text ? (JSON.parse(text) as Json) : {} };
  }

  const discover = await rpc('server/discover');
  if (discover.status !== 200 || discover.body['result']?.resultType !== 'complete') {
    return [{ id: 'discover', status: 'fail', message: `server/discover failed (HTTP ${discover.status})` }];
  }
  checks.push({ id: 'discover', status: 'pass', message: 'server/discover answered' });

  const list = await rpc('tools/list');
  const tools: Json[] = list.body['result']?.tools ?? [];
  if (tools.length === 0 || tools.some((t) => t['name'] === 'doorbell_status')) {
    checks.push({
      id: 'tools-list',
      status: 'fail',
      message: 'No app catalog yet: open the app so it connects once',
    });
    return checks;
  }
  checks.push({ id: 'tools-list', status: 'pass', message: `${tools.length} tool(s) listed` });

  for (const tool of tools) {
    const name = String(tool['name']);
    const readOnly = tool['annotations']?.readOnlyHint === true;
    if (!readOnly) {
      checks.push({
        id: 'write-skipped',
        tool: name,
        status: 'warn',
        message: 'Write tool: not called by design',
      });
      continue;
    }
    const input: Json = tool['inputSchema'] ?? {};
    const output: Json | undefined = tool['outputSchema'];

    // H2: the device validates arguments before the handler runs.
    if (input['additionalProperties'] === false) {
      const r = await rpc('tools/call', { name, arguments: { [PROBE]: 1 } });
      const isError = r.body['result']?.isError === true || r.body['error'] !== undefined;
      checks.push({
        id: 'H2-unknown-argument',
        tool: name,
        status: isError ? 'pass' : 'fail',
        message: isError
          ? 'Unknown argument refused'
          : 'An unknown argument was accepted although additionalProperties is false',
      });
    }

    // H6: list tools are bounded.
    const maxPage = tool['_meta']?.['io.github.doorbell-mcp/maxPageSize'];
    if (typeof maxPage === 'number') {
      const r = await rpc('tools/call', { name, arguments: { limit: maxPage + 1 } });
      const refused = r.body['result']?.isError === true;
      checks.push({
        id: 'H6-page-bound',
        tool: name,
        status: refused ? 'pass' : 'fail',
        message: refused
          ? `limit ${maxPage + 1} refused`
          : `limit above maxPageSize (${maxPage}) was accepted`,
      });
    }

    // H3/H4: a call with no arguments either succeeds with a valid result or refuses cleanly.
    const required: unknown[] = Array.isArray(input['required']) ? input['required'] : [];
    if (required.length > 0) continue;
    const r = await rpc('tools/call', { name, arguments: {} });
    const result: Json | undefined = r.body['result'];
    if (!result) {
      checks.push({
        id: 'H4-result',
        tool: name,
        status: 'fail',
        message: `JSON-RPC error ${r.body['error']?.code}`,
      });
      continue;
    }
    if (!Array.isArray(result['content']) || result['content'].length === 0) {
      checks.push({ id: 'H4-result', tool: name, status: 'fail', message: 'Result has no content blocks' });
      continue;
    }
    if (r.text.length > maxChars) {
      checks.push({
        id: 'result-size',
        tool: name,
        status: 'warn',
        message: `Result is ${r.text.length} characters`,
      });
    }
    if (result['isError'] === true) {
      checks.push({
        id: 'H3-refusal',
        tool: name,
        status: 'pass',
        message: 'Refused with a tool error (allowed)',
      });
      continue;
    }
    if (output) {
      if (!('structuredContent' in result)) {
        checks.push({
          id: 'H4-structured',
          tool: name,
          status: 'fail',
          message: 'outputSchema declared but no structuredContent',
        });
      } else if (!ajv.validate(output, result['structuredContent'])) {
        checks.push({
          id: 'H4-structured',
          tool: name,
          status: 'fail',
          message: `structuredContent does not match outputSchema: ${ajv.errorsText()}`,
        });
      } else {
        checks.push({
          id: 'H4-structured',
          tool: name,
          status: 'pass',
          message: 'structuredContent matches outputSchema',
        });
      }
    } else {
      checks.push({ id: 'H4-content', tool: name, status: 'pass', message: 'Content returned' });
    }
  }
  return checks;
}
