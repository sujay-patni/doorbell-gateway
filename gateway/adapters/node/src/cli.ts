#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { jsonLogger, MemoryStorage, randomId, wakeOptionsFromConfig } from '@doorbell-mcp/gateway-core';
import { SqliteStorage } from './sqlite-storage.ts';
import { startNodeGateway } from './server.ts';

const usage = `doorbell — agent gateway for on-device apps

Usage:
  doorbell dev    [--port 8787] [--registration open] Local development gateway: in-memory, dev tokens on,
                                                      prints an invite code. Not for the internet.
  doorbell serve  --public-url URL [--port 8787] [--host 0.0.0.0] [--db doorbell.db]
                  [--origin-policy any|allowlist] [--allowed-origin URL ...]
                  [--registration invite|open] [--registration-app-id ID ...]
                  [--client-ip socket|cf-connecting-ip|x-forwarded-for] [--idle-install-days N]
                                                      Needs DOORBELL_ADMIN_SECRET in the environment.
                                                      --origin-policy any (default) accepts requests from
                                                      any web page Origin; access still needs an OAuth token
                                                      approved on the phone. allowlist accepts only this
                                                      gateway's origin and each --allowed-origin.
                                                      --registration invite (default) needs an invite per
                                                      install; open lets any app install register itself
                                                      (rate-limited per --client-ip, default socket; idle
                                                      installs expire after 30 days unless
                                                      --idle-install-days says otherwise, 0 = never).
  doorbell invite --public-url URL                    Creates an invite on a running gateway
                                                      (uses DOORBELL_ADMIN_SECRET).
`;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    port: { type: 'string', default: '8787' },
    host: { type: 'string' },
    db: { type: 'string', default: 'doorbell.db' },
    'public-url': { type: 'string' },
    'dev-tokens': { type: 'boolean', default: false },
    'origin-policy': { type: 'string', default: 'any' },
    'allowed-origin': { type: 'string', multiple: true },
    registration: { type: 'string', default: 'invite' },
    'registration-app-id': { type: 'string', multiple: true },
    'client-ip': { type: 'string', default: 'socket' },
    'idle-install-days': { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  },
});

const command = positionals[0];
if (values.help || !command) {
  process.stdout.write(usage);
  process.exit(command ? 0 : 1);
}

const port = Number(values.port);

if (command === 'dev') {
  const adminSecret = randomId('adm');
  const publicUrl = values['public-url'] ?? `http://localhost:${port}`;
  const node = await startNodeGateway({
    port,
    publicUrl,
    storage: new MemoryStorage(),
    logger: jsonLogger((l) => process.stderr.write(`${l}\n`)),
    adminSecret,
    devTokens: true,
    registration: values.registration === 'open' ? 'open' : 'invite',
  });
  const { invite } = await node.gateway.createInvite();
  process.stdout.write(
    `Doorbell dev gateway on ${publicUrl} (in-memory, development tokens ON)\n` +
      `Invite code: ${invite}\n` +
      `Register an app with:  POST ${publicUrl}/v1/installs\n`,
  );
} else if (command === 'serve') {
  const adminSecret = process.env['DOORBELL_ADMIN_SECRET'];
  const publicUrl = values['public-url'];
  if (!adminSecret || adminSecret.length < 24 || !publicUrl) {
    process.stderr.write('serve needs --public-url and DOORBELL_ADMIN_SECRET (at least 24 characters)\n');
    process.exit(2);
  }
  const originPolicy = values['origin-policy'];
  if (originPolicy !== 'any' && originPolicy !== 'allowlist') {
    process.stderr.write('--origin-policy must be any or allowlist\n');
    process.exit(2);
  }
  const registration = values.registration;
  if (registration !== 'invite' && registration !== 'open') {
    process.stderr.write('--registration must be invite or open\n');
    process.exit(2);
  }
  const clientIpSource = values['client-ip'];
  if (
    clientIpSource !== 'socket' &&
    clientIpSource !== 'cf-connecting-ip' &&
    clientIpSource !== 'x-forwarded-for'
  ) {
    process.stderr.write('--client-ip must be socket, cf-connecting-ip or x-forwarded-for\n');
    process.exit(2);
  }
  const idleDays = values['idle-install-days'];
  if (idleDays !== undefined && !/^\d{1,4}$/.test(idleDays)) {
    process.stderr.write('--idle-install-days must be a whole number of days (0 = never)\n');
    process.exit(2);
  }
  const storage = new SqliteStorage(values.db);
  const logger = jsonLogger((line) => process.stderr.write(`${line}\n`));
  const node = await startNodeGateway({
    port,
    host: values.host ?? '0.0.0.0',
    publicUrl,
    storage,
    logger,
    ...wakeOptionsFromConfig(process.env['DOORBELL_WAKE_CONFIG'], storage, logger),
    adminSecret,
    devTokens: values['dev-tokens'],
    originPolicy,
    allowedOrigins: values['allowed-origin'],
    registration,
    clientIpSource,
    ...(values['registration-app-id'] && { registrationAppIds: values['registration-app-id'] }),
    ...(idleDays !== undefined && { idleInstallMs: Number(idleDays) * 86_400_000 }),
  });
  process.stderr.write(
    `Doorbell gateway listening on port ${node.port} as ${publicUrl} (registration: ${registration})\n`,
  );
} else if (command === 'invite') {
  const adminSecret = process.env['DOORBELL_ADMIN_SECRET'];
  const publicUrl = values['public-url'];
  if (!adminSecret || !publicUrl) {
    process.stderr.write('invite needs --public-url and DOORBELL_ADMIN_SECRET\n');
    process.exit(2);
  }
  const res = await fetch(`${publicUrl.replace(/\/+$/, '')}/v1/admin/invites`, {
    method: 'POST',
    headers: { authorization: `Bearer ${adminSecret}`, 'content-type': 'application/json' },
    body: '{}',
  });
  if (!res.ok) {
    process.stderr.write(`Failed: HTTP ${res.status}\n`);
    process.exit(1);
  }
  process.stdout.write(`${JSON.stringify(await res.json())}\n`);
} else {
  process.stdout.write(usage);
  process.exit(1);
}
