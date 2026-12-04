#!/usr/bin/env node
/**
 * Runs the official MCP conformance suite (server scenarios) through a Doorbell gateway:
 * Node dev gateway (in-memory) ← tunnel ← examples/conformance_app (Dart) ; runner → auth-proxy → gateway.
 *
 *   DART=/path/to/dart node conformance/src/official.ts [--runner "npx -y @modelcontextprotocol/conformance@0.1.16"]
 *        [--out dir] [-- extra runner args, e.g. --suite all --spec-version 2026-07-28]
 *
 * Exits with the runner's exit code. Results are written to --out (default: a temp dir) by the runner.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { MemoryStorage, silentLogger } from '@doorbell-mcp/gateway-core';
import { startNodeGateway } from '@doorbell-mcp/gateway-node';

const run = promisify(execFile);
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    runner: { type: 'string', default: 'npx -y @modelcontextprotocol/conformance@0.1.16' },
    out: { type: 'string' },
  },
});
const DART = process.env['DART'] ?? 'dart';
const repo = fileURLToPath(new URL('../../', import.meta.url));
const appDir = join(repo, 'examples/conformance_app');
const work = mkdtempSync(join(tmpdir(), 'doorbell-official-'));
const out = values.out ?? join(work, 'results');
const children: ChildProcess[] = [];

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

function waitFor(child: ChildProcess, text: string, stream: 'stdout' | 'stderr'): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for "${text}"`)), 60_000);
    child[stream]!.on('data', (d: Buffer) => {
      if (d.toString().includes(text)) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.on('exit', (code) => reject(new Error(`exited ${code} before "${text}"`)));
  });
}

const gwPort = await freePort();
const proxyPort = await freePort();
const node = await startNodeGateway({
  port: gwPort,
  publicUrl: `http://localhost:${gwPort}`,
  storage: new MemoryStorage(),
  logger: silentLogger,
  devTokens: true,
  wakeHoldMs: 10_000,
  requestsPerMinute: 10_000,
});
let exitCode = 1;
try {
  const { invite } = await node.gateway.createInvite();
  const state = join(work, 'app.json');
  await run(
    DART,
    [
      'run',
      'conformance_app',
      'register',
      '--gateway',
      `http://localhost:${gwPort}`,
      '--invite',
      invite,
      '--state',
      state,
    ],
    { cwd: appDir },
  );
  const reg = JSON.parse(readFileSync(state, 'utf8')).registration as { installId: string; devToken: string };

  const app = spawn(DART, ['run', 'conformance_app', 'serve', '--state', state], { cwd: appDir });
  children.push(app);
  await waitFor(app, 'connected', 'stdout');

  const proxy = spawn(process.execPath, [
    join(repo, 'conformance/src/auth-proxy.ts'),
    '--target',
    `http://localhost:${gwPort}/i/${reg.installId}/mcp`,
    '--token',
    reg.devToken,
    '--port',
    String(proxyPort),
  ]);
  children.push(proxy);
  await waitFor(proxy, 'auth-proxy on', 'stderr');

  const [cmd, ...cmdArgs] = values.runner.split(' ');
  const runner = spawn(
    cmd!,
    [...cmdArgs, 'server', '--url', `http://localhost:${proxyPort}/mcp`, '-o', out, ...positionals],
    { stdio: 'inherit', cwd: repo },
  );
  exitCode = await new Promise<number>((resolve) => runner.on('exit', (code) => resolve(code ?? 1)));
  process.stderr.write(`\nResults: ${out}\n`);
} finally {
  for (const c of children) c.kill('SIGKILL');
  await node.close();
}
process.exit(exitCode);
