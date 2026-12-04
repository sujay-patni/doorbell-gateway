#!/usr/bin/env node
/**
 * Test-only: forwards localhost requests to a gateway connector URL, adding `Authorization: Bearer <token>`.
 * Lets tools without an auth option (the official MCP conformance runner) test a development gateway.
 * Every other header, including Host and Origin, is passed through unchanged so the gateway's own
 * Host/Origin checks are what the runner observes.
 *
 *   node conformance/src/auth-proxy.ts --target http://localhost:8787/i/<installId>/mcp --token dbt_… [--port 8799]
 */
import { createServer, request } from 'node:http';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    target: { type: 'string' },
    token: { type: 'string' },
    port: { type: 'string', default: '8799' },
  },
});
if (!values.target || !values.token) {
  process.stderr.write('usage: auth-proxy --target URL --token TOKEN [--port 8799]\n');
  process.exit(2);
}
const target = new URL(values.target);
if (target.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(target.hostname)) {
  process.stderr.write('auth-proxy only forwards to a loopback http:// gateway\n');
  process.exit(2);
}
const token = values.token;

createServer((req, res) => {
  const headers = { ...req.headers, authorization: `Bearer ${token}` };
  const upstream = request(
    {
      host: target.hostname.replace(/^\[|\]$/g, ''),
      port: target.port,
      path: target.pathname,
      method: req.method,
      headers,
    },
    (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
    },
  );
  upstream.on('error', () => res.writeHead(502).end());
  req.pipe(upstream);
}).listen(Number(values.port), '127.0.0.1', () => {
  process.stderr.write(`auth-proxy on http://127.0.0.1:${values.port}/mcp → ${target.href}\n`);
});
