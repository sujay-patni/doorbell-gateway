# Doorbell

**Let AI agents reach data that lives on a phone — with the phone in control.**

Doorbell is a self-hostable gateway plus an app SDK. An app describes what it offers (its tools, in
standard [MCP](https://modelcontextprotocol.io)); agents such as Claude, ChatGPT, Claude Code and Codex
connect to a URL on your gateway; the gateway answers discovery from a cached catalog and forwards each
call through a tunnel the phone opened. The phone checks every call again and can refuse it.

> **Status: early development (0.1).** OAuth with on-phone pairing passes automated tests on Node and
> local workerd, and an Android app has paired over HTTPS with biometric approval. Hosted Cloudflare
> deployment, Claude and ChatGPT connector runs and real push delivery are not yet verified. Expect
> breaking changes before 1.0. See [release notes](docs/releases/0.1.md).

```
Agent (Claude, ChatGPT, …) ──HTTPS / MCP──► Doorbell gateway ◄──WebSocket tunnel── App + Doorbell SDK (phone)
                                            caches the catalog       (phone dials out)
```

## Try it locally (5 minutes)

Needs Node 24+ and Dart 3.8+. CI uses Node 24 (`.nvmrc`), Dart 3.13.7 and Flutter 3.47.9.

```bash
npm ci && dart pub get
npm run dev                       # prints an invite code; keep it running
```

In another terminal:

```bash
cd examples/echo_app
dart run echo_app register --gateway http://localhost:8787 --invite inv_…   # prints the connector URL
dart run echo_app serve
```

To try open self-registration instead, start the gateway with `npm run dev -- --registration open`
and leave out `--invite`.

Then point any MCP client at the connector URL with the development token from
`examples/echo_app/.doorbell/echo.json`:

```bash
npx @modelcontextprotocol/inspector --cli http://localhost:8787/i/<installId>/mcp \
  --transport http --header "Authorization: Bearer <devToken>" --method tools/list
```

## What is in this repository

| Path | What |
| --- | --- |
| [`spec/`](spec) | Tunnel protocol, App Contract, catalog and frame JSON Schemas, versioning |
| [`gateway/core`](gateway/core) | Runtime-independent gateway: MCP edge (2026-07-28 and 2025-era clients), catalog cache, tunnel hub |
| [`gateway/adapters/node`](gateway/adapters/node) | Node.js server, SQLite storage, `doorbell` CLI |
| [`gateway/adapters/cloudflare`](gateway/adapters/cloudflare) | Local Workers adapter, Durable Objects and workerd verification |
| [`sdks/dart/doorbell`](sdks/dart/doorbell) | Dart SDK core: catalog, tunnel client, call handling, grants, registration, push-target updates |
| [`sdks/dart/doorbell_flutter`](sdks/dart/doorbell_flutter) | Flutter/Android: Keystore install key, encrypted registration and grant stores, pairing dialog, connections widget, wake handoff |
| [`conformance`](conformance) | `doorbell-conformance check` (catalogs) and `run` (live app); runner for the official MCP suite |
| [`examples/echo_app`](examples/echo_app) | Smallest app, synthetic data, used by tests |
| [`examples/conformance_app`](examples/conformance_app) | Fixture tools the official MCP conformance suite calls |
| [`examples/flutter_notes_app`](examples/flutter_notes_app) | Android notes app on synthetic data: register, pair with biometrics, revoke |
| [`docs`](docs) | [Authorization](docs/authorization.md), [wake](docs/wake.md), [threat model](docs/security/threat-model.md), [conformance results](docs/conformance-results.md) |

## Use the SDK in an app

A Dart or Flutter app declares its tools in a catalog, registers its install key with a gateway once,
and then keeps a tunnel open while it is in use:

```dart
// doorbell_flutter: creates or reuses the Android Keystore key and registers it.
final registration = await registerAndroidInstall(
  gateway: Uri.parse('https://gw.example'),
  appId: 'dev.example.notes',
);
final tunnel = DoorbellTunnel(
  tunnelUrl: registration.tunnelUrl,
  installId: registration.installId,
  key: await AndroidInstallKey.load(create: false),
  grants: grants, // AndroidGrantStore
  server: DoorbellServer.withGrants(catalog, grants),
  onPairRequest: approveOnPhone, // e.g. showDoorbellPairingDialog
);
```

The phone approves each new agent connection (see
[`doorbell_flutter`](sdks/dart/doorbell_flutter/README.md) and the
[notes example](examples/flutter_notes_app/lib/main.dart) for the complete wiring). Pure Dart apps use
`package:doorbell` directly; [`examples/echo_app`](examples/echo_app) is the smallest one.

## Run a gateway

- **Node:** `node gateway/adapters/node/src/cli.ts serve` (SQLite); the package installs it as `doorbell`.
  `--help` lists the options.
- **Agents need public HTTPS.** Claude, ChatGPT and other hosted agents reach the gateway over the internet.
  Make sure no CDN or bot filter in front of it blocks their MCP user agents (Claude uses `Claude-User`).
  See [connecting real clients](docs/authorization.md#connecting-real-clients-needs-a-public-https-gateway).
- **Cloudflare Workers:** a Durable Objects adapter runs under local workerd; see
  [its README](gateway/adapters/cloudflare/README.md). Hosted deployment is not yet verified.
- **Wake:** optional FCM and UnifiedPush providers can ask an offline app to reconnect. Delivery through
  real providers is not yet verified. See [gateway wake configuration](docs/wake.md).

The Flutter example's Gradle wrapper is generated by `flutter` on first build.

## Privacy model in one paragraph

The gateway stores install public keys, catalogs (schemas only), invites and token hashes. It never stores
or logs request or response content (a CI test checks this). It does see that content in memory while
forwarding, because agents' servers speak HTTPS to it — which is why you can host it yourself.

## Security notes

- **Any web page can call a public gateway.** By default the gateway accepts requests from any browser
  `Origin`. Without a token approved on the phone, every request gets `401`. Access rests on OAuth bearer
  tokens with PKCE, tokens bound to one connector, no cookies or other ambient credentials, and on-phone
  approval. To accept only your own origins, run `doorbell serve --origin-policy allowlist
  [--allowed-origin URL ...]`. See [the threat model](docs/security/threat-model.md).
- **Registration is invite-only by default.** `doorbell serve --registration open` lets anyone who
  installs a Doorbell app register it without an invite. That is how a public gateway serves an app
  published to many people. In every mode the app generates its key on the device and proves possession
  of it when it registers. Open mode adds per-IP and overall rate limits (`--client-ip` selects where the
  client IP is read from behind a proxy). Installs idle for 30 days are deleted, and the app registers
  again automatically (`--idle-install-days`). `--registration-app-id` limits registration to named
  apps. See [the threat model](docs/security/threat-model.md).
- Development gateways (`doorbell dev`) and `--dev-tokens` are for localhost only.

## Development

```bash
npm run lint && npm run typecheck && npm test        # TypeScript
DART=$(which dart) npm run test:e2e                  # Node and the Dart app
DART=$(which dart) npm run test:e2e:cloudflare       # Local workerd and the Dart app
(cd sdks/dart/doorbell && dart test)                 # Dart SDK
(cd sdks/dart/doorbell_flutter && flutter test)      # Flutter SDK
(cd examples/flutter_notes_app && flutter test)      # Android example
```

See [CONTRIBUTING.md](CONTRIBUTING.md). Security reports: [SECURITY.md](SECURITY.md).

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
