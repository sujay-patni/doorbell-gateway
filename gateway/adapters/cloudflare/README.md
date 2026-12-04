# Doorbell on Cloudflare Workers

The Worker routes HTTP requests to a SQLite Durable Object called GatewayRegistry. Each app
installation has an InstallHub Durable Object for its authenticated WebSocket. The hub restores
the connection and its pairing window from the socket attachment after hibernation. SQLite
holds registration, catalog and OAuth records. Short-lived pairing records are encrypted with a
Worker secret. The browser polling link uses a separate secret from the correlation ID in the
phone-signed grant. Registration challenge and client address buckets are kept as hashes. Call arguments
and results are forwarded in memory.

## Try it on your machine

From the repository root, add a local key if the ignored `.dev.vars` file does not exist:

```sh
(
  umask 077
  set -C
  node -e 'process.stdout.write("PAIRING_STORAGE_KEY=" + require("node:crypto").randomBytes(32).toString("base64url") + "\n")' \
    > gateway/adapters/cloudflare/.dev.vars
)
```

If you already have a `.dev.vars` file, add `PAIRING_STORAGE_KEY` to it with a fresh 32-byte
random base64url value. Then start the Worker:

```sh
npm ci
dart pub get
npm exec -- wrangler dev --local --config gateway/adapters/cloudflare/wrangler.jsonc \
  --ip 127.0.0.1 --log-level warn
```

In another terminal, register the synthetic echo app without an invite and keep the app running:

```sh
cd examples/echo_app
dart run echo_app register --gateway http://127.0.0.1:8787
dart run echo_app serve --approve ask
```

Use the connector URL printed by the app from an OAuth-capable MCP client. Open pairing in the app
with `accept`, follow the client's authorization prompt, compare the codes and approve. This adapter
uses OAuth for connector access.

`npm run test:e2e:cloudflare` runs the Dart OAuth suite on a loopback Worker and forces eviction of
the Registry and an authenticated InstallHub in workerd. Local Worker state lives in Wrangler's
ignored state directory.

## Worker configuration

| Setting | Purpose |
| --- | --- |
| `PUBLIC_URL` | Exact gateway origin used in signed handshakes and OAuth metadata. The supplied local config uses `http://127.0.0.1:8787`. |
| `REGISTRATION` | `open` in the supplied config. Set `invite` to require an invite. |
| `REGISTRATION_APP_IDS` | Optional comma-separated allowlist of application IDs. |
| `PAIRING_STORAGE_KEY` | Required secret with 32 random bytes encoded as base64url. Keep the same key across restarts. Rotation invalidates pending pairings and starts fresh registration counters. |
| `DOORBELL_WAKE_CONFIG` | Optional secret for operator-provisioned FCM/UnifiedPush recipients. See [gateway wake configuration](../../../docs/wake.md). |
| `ADMIN_SECRET` | Optional secret binding for the invite issuance endpoint. |
| `ORIGIN_POLICY` | `any` by default for public origins. Set `allowlist` to limit accepted Origins. Loopback retains the core DNS-rebinding checks. |
| `ALLOWED_ORIGINS` | Optional comma-separated extra origins. |

Wrangler's local `warn` level omits its development access log. The Worker configuration disables
platform invocation logs. The gateway's structured events omit query strings, pairing IDs and
call bodies.

Local workerd checks cover approval before and after Registry eviction and registration rate
limits across eviction. Hosted verification remains pending.
