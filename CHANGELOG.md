# Changelog

All notable changes are recorded here. Packages are versioned separately once published.

## 0.1.0 — 5 Dec 2026

### Added

- Connector request logging for diagnosing agent platforms. Every request to `/i/<id>/mcp` logs an
  `mcp.start` event when it arrives. It and `mcp.refused` carry coarse classes: `ua` (`claude-user`,
  `claude`, `httpx`, `curl`, `browser`, `other` or `none`), `auth` (`none`, `bearer` or `other`) and
  `origin` (`none`, `own`, `listed` or `other`). The access log adds `ua`. Header values and tokens are
  never logged. If OAuth succeeds but no `mcp.start` follows, the requests are being stopped before the
  gateway, for example by CDN or bot rules blocking the platform's MCP user agent.
- Gateway wake providers for FCM HTTP v1 and UnifiedPush (RFC 8291, optional VAPID), configured by the
  operator through `DOORBELL_WAKE_CONFIG`. An authorized call that finds its tunnel offline asks the
  install to reconnect and waits up to 15 seconds in total. Push payloads carry only a fixed `connect`
  signal. Per-install hourly quota and cooldown.
- Install-signed push-target enrollment and rotation: `PUT /v1/installs/{id}/push` with a compact JWS,
  replay and stale-order protection, and `updatePushTarget` in the Dart SDK.
- `doorbell_flutter`: `DoorbellWakeCoordinator` and `androidWakeSignals` admit a fresh wake signal and
  hand it to a bounded background tunnel session. Foreground-only access stays the default.
- Cloudflare Workers adapter (local): a `GatewayRegistry` Durable Object with SQLite storage and one
  hibernatable `InstallHub` Durable Object per install. Pairing records are encrypted with a Worker
  secret. `npm run test:e2e:cloudflare` runs the Dart OAuth suite against local workerd, including
  forced eviction.
- Open self-registration (`--registration open`). Registration needs a
  single-use challenge signed by the new install key, in every mode. Open mode adds per-IP and overall
  hourly limits with a configurable client-IP source (`--client-ip`), and deletes installs idle for
  30 days (`--idle-install-days`). Their next handshake closes with 4404, and the Dart SDK registers
  again through `DoorbellTunnel.onUnknownInstall`. There is an optional `--registration-app-id`
  allowlist. `doorbell_flutter` adds `registerAndroidInstall` and `reregisterAndroidInstall`.
- **Breaking:** `POST /v1/installs` requires `challenge` and `sig` (tunnel/1 §6). Older SDKs cannot
  register.
- A public gateway accepts any `Origin` by default (`--origin-policy any|allowlist`).

- OAuth 2.1 authorization server per gateway and resource-server checks per connector: RFC 8414 and
  RFC 9728 metadata, Client ID Metadata Documents (SSRF-guarded fetch, cached), Dynamic Client
  Registration, PKCE S256, RFC 8707 resource binding, RFC 9207 `iss`, rotating refresh tokens with reuse
  detection, code-replay revocation, RFC 7009 revocation. Tokens stored only as hashes.
- Pairing on the phone: "Accept new connection" window, `pair.request`/`pair.result`, phone-signed grants
  (JWS), `grant.sync` revocation and reconciliation on reconnect (tunnel/1 §4).
- Dart SDK: `GrantStore` (memory, file), `PairRequest`/`PairDecision`, `signGrant`,
  `DoorbellServer.withGrants`, `DoorbellTunnel.acceptNewConnections/revokeGrant`; dev CLI `--approve`.
- docs/authorization.md.
- Tunnel Protocol v1 and App Contract v1 specifications with JSON Schemas.
- Gateway core: MCP 2026-07-28 and 2025-era (legacy `initialize`) edge, catalog cache with scope
  filtering, tunnel hub with signed handshake, concurrency limits, deadlines and cancellation.
- Node adapter with SQLite storage and the `doorbell` CLI (`dev`, `serve`, `invite`).
- Dart SDK core: catalog, RFC 8785 hashing, P-256 install keys, tunnel client, call handling with
  on-device grant/scope/argument checks, registration.
- `doorbell-conformance check` and `run`; echo and conformance fixture example apps; end-to-end and
  no-bodies-stored tests; official MCP conformance suite in CI with an expected-failures baseline.
- Dart SDK: tools may return content blocks (`ToolResult`: text, image, audio, embedded resource);
  `outputSchema` is optional for such tools; `package:doorbell/dev_cli.dart` for development apps.
- Loopback development gateways accept loopback Origins and refuse foreign Host names (DNS rebinding).
- Catalogs using `x-mcp-header` (SEP-2243) are rejected until the gateway validates `Mcp-Param-*`.

### Fixed

- The Cloudflare adapter keeps registration challenges, hourly limits, pending OAuth approvals and an
  authenticated socket's acceptance window across Durable Object eviction.
- The Dart SDK checks call admission before tool lookup, bounds admission by the call deadline and
  cancellation, and drops a late result after revocation.
- The tunnel reports itself connected only after the gateway accepts the catalog.
