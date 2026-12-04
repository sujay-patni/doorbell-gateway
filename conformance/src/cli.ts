#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { checkAppCatalog } from './check.ts';
import { runLiveChecks } from './live.ts';

const usage =
  'usage:\n' +
  '  doorbell-conformance check <catalog.json | ->\n' +
  '      Checks a Doorbell catalog against the App Contract (C1–C7) and JSON Schema 2020-12.\n' +
  '  doorbell-conformance run --url <connector URL> --token <devToken>\n' +
  '      Drives the running app through a gateway (H2–H4, H6). Calls read-only tools only.\n';

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { url: { type: 'string' }, token: { type: 'string' } },
});
const [command, file] = positionals;

if (command === 'check' && file) {
  const text = file === '-' ? readFileSync(0, 'utf8') : readFileSync(file, 'utf8');
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    process.stderr.write('Not valid JSON\n');
    process.exit(1);
  }
  const problems = checkAppCatalog(value);
  for (const p of problems)
    process.stdout.write(`${p.severity.toUpperCase().padEnd(7)} ${p.path || '/'}  ${p.message}\n`);
  const errors = problems.filter((p) => p.severity === 'error').length;
  process.stdout.write(
    errors === 0 ? `PASS (${problems.length} warning(s))\n` : `FAIL (${errors} error(s))\n`,
  );
  process.exit(errors === 0 ? 0 : 1);
} else if (command === 'run' && values.url && values.token) {
  const checks = await runLiveChecks({ url: values.url, token: values.token });
  for (const c of checks) {
    process.stdout.write(
      `${c.status.toUpperCase().padEnd(5)} ${c.id.padEnd(20)} ${(c.tool ?? '').padEnd(24)} ${c.message}\n`,
    );
  }
  const failed = checks.filter((c) => c.status === 'fail').length;
  process.stdout.write(
    failed === 0 ? `PASS (${checks.length} checks)\n` : `FAIL (${failed} of ${checks.length})\n`,
  );
  process.exit(failed === 0 ? 0 : 1);
} else {
  process.stderr.write(usage);
  process.exit(2);
}
