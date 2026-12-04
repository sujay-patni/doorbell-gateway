# Threat model

This file records security trade-offs as they are decided, so they can be reviewed. A fuller threat
model will follow before 1.0.

## Browser Origins on a public gateway

**Decision (24 Nov 2026):** a public (non-loopback) gateway accepts MCP requests from any
`Origin` header by default (`originPolicy: 'any'`, `doorbell serve --origin-policy any`).

**Why.** The MCP Streamable HTTP transport asks servers to validate `Origin`. That rule defends two kinds of
server:

- servers that trust ambient credentials, such as cookies or a corporate network;
- servers on loopback, which DNS rebinding can reach.

A public Doorbell gateway is neither. Agent platforms' servers may send their own `Origin`. A fixed list
would break clients the gateway has not heard of, and gives no protection the bearer token does not already
give.

**What this allows.** Any web page that a person opens can send requests to the connector URL from their
browser. It can also read the responses if the browser's CORS rules let it.

**What still protects the user.** Without a valid token, the request is rejected with `401`.

- **OAuth bearer tokens only.** The MCP endpoint never uses cookies, sessions or other ambient credentials.
  A browser holds nothing that a foreign page could use.
- **On-phone approval.** A token exists only after the person approves the pairing in the app. They first
  compare the code shown in the browser with the one on the phone. Scopes are limited to what they approve.
- **PKCE (S256) and audience binding.** Authorization codes are useless without the client's verifier.
  Each token is bound to one connector (`resource`, RFC 8707) and is checked on every request.
- **Short-lived, revocable tokens.** Access tokens last 1 hour. Refresh tokens rotate on every use, and
  reusing one revokes the whole connection. Revoking on the phone takes effect immediately.

**Residual risk.** A page that already holds a stolen token can use it from a browser as easily as from a
server. The `Origin` check would not stop that either. Rate limits and audit events apply in both cases.

**Restricting it.** Self-hosters can set `originPolicy: 'allowlist'` (`--origin-policy allowlist`). The
gateway then accepts only its own origin and each `allowedOrigins` / `--allowed-origin` entry. Requests
without an `Origin` header, which is what agents' servers usually send, are unaffected.

**Loopback development gateways** ignore this setting. They always accept only loopback origins, and they
refuse non-loopback `Host` names (MCP DNS-rebinding rule).

## Install registration and open self-registration

**Decision (25 Nov 2026, project owner):** gateways can run in **open** registration mode
(`doorbell serve --registration open`). The owner's public gateway uses it, so anyone who installs an app
built on Doorbell can connect it to their own agent without asking the operator for an invite. The
software default stays **invite**, so a private self-host is closed unless its operator opens it.

**Every mode.** The app generates its install key on the device, for example as a non-exportable Android
Keystore key. The gateway only ever receives the public key. Registration needs a single-use, five-minute
challenge. The app signs it, together with the gateway issuer, app ID and public key. A registration
request therefore cannot be replayed, moved to another gateway or app ID, or used to register a key the
sender does not hold. In invite mode the invite is consumed only after the signature has verified, so a
forged request cannot burn an invite.

**What open mode allows.** Anyone can create installs and get connector URLs. An install is useless to
anyone except the holder of its key:

- the tunnel handshake requires a signature from that key;
- agents need a grant that the person approved on the phone holding it.

**Threats and mitigations in open mode.**

| Threat | Mitigation |
| --- | --- |
| Storage and connection exhaustion by mass registration | Per-IP limit (10 per hour by default) and overall limit (500 per hour) on registrations; per-IP limit on challenges (60 per hour); at most 10,000 outstanding challenges; existing per-install request, frame, concurrency and catalog-size limits |
| Abandoned installs piling up | Installs with no tunnel connection for 30 days are deleted with their catalog, grants, codes and tokens (`--idle-install-days`; 0 disables). Installs with a live tunnel are never deleted. The next handshake gets close code 4404 and the SDK registers again with the same key. The connector URL changes and agents must be connected again |
| Forged client IPs bypassing per-IP limits | The client IP comes from the TCP peer by default. `--client-ip cf-connecting-ip` or `x-forwarded-for` (last entry) must be used only behind Cloudflare or one trusted proxy. Otherwise clients can set those headers themselves. Requests without a known IP share one bucket |
| Unwanted apps on an operator's gateway | Optional `--registration-app-id` allowlist (both modes). The owner's public gateway does not use it for now |
| Replay of an observed registration | Single-use challenge; signature bound to issuer, challenge, app ID and key |

**Residual risk.**

- An attacker with many IP addresses can still register up to the overall hourly limit. Each install
  costs a row and, while connected, one WebSocket.
- Rate limits are in memory per process (per Durable Object on Workers), so they reset on restart.
- App IDs are self-declared: an allowlist keeps out honest apps that are not on it, not a determined
  impersonator. Grants and data access still rest on the phone.
