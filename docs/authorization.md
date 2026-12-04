# Authorization

Doorbell uses standard MCP authorization, so Claude, ChatGPT, Claude Code, Codex and any MCP client work
without changes. The difference from a normal OAuth server: **the user consents on their phone**, not in
the browser. The browser page only shows a short code to compare.

## Roles

| Role | Who |
| --- | --- |
| Protected resource | Each connector URL `https://<gateway>/i/<installId>/mcp` |
| Authorization server | The gateway, issuer `https://<gateway>` (one for all installs) |
| Resource owner | The person holding the phone |
| Authority over grants | The app on the phone (it signs every grant; it can revoke any time) |

## Endpoints

| Endpoint | Spec |
| --- | --- |
| `GET /.well-known/oauth-protected-resource/i/<installId>/mcp` | RFC 9728; `scopes_supported` come from the app's catalog |
| `GET /.well-known/oauth-authorization-server` | RFC 8414; `client_id_metadata_document_supported`, `authorization_response_iss_parameter_supported`, S256 only |
| `POST /oauth/register` (and `/register`) | RFC 7591 Dynamic Client Registration (deprecated in MCP; kept for older clients). Public clients only |
| `GET /oauth/authorize` (and `/authorize`) | OAuth 2.1 code flow, PKCE S256 required, `resource` (RFC 8707) required |
| `GET /oauth/pair/<pairId>` | The waiting page (no scripts; refreshes itself) |
| `POST /oauth/token` (and `/token`) | `authorization_code`, `refresh_token`; public clients (`none`) |
| `POST /oauth/revoke` | RFC 7009; revoking a refresh token removes the connection |

Unauthenticated MCP requests get `401` with
`WWW-Authenticate: Bearer resource_metadata="…/.well-known/oauth-protected-resource/i/<installId>/mcp"`.

## Clients

- **Client ID Metadata Documents** (preferred): a `client_id` that is an HTTPS URL is fetched (no
  redirects, 5 s, 5 KB, public hosts only, cached up to 24 h) and must contain the same `client_id`, a
  `client_name` and `redirect_uris`. Only `token_endpoint_auth_method: none`.
- **Dynamic Client Registration**: returns a public `client_id` (`dc_…`) with no secret.
- Redirect URIs must match exactly; `http://127.0.0.1`/`localhost` redirects may use any port (RFC 8252).

## The flow

1. In the app the user turns on **Accept new connection** (at most 10 minutes; one approval closes it).
2. The agent opens `/oauth/authorize`. The gateway checks client, redirect URI, PKCE and `resource`,
   then sends `pair.request` to the phone and shows a waiting page with a code such as `TULIP-42`.
3. The phone shows the same code, the client's name (for CIMD clients, the domain it is published on) and
   the scopes. The user unticks scopes or rejects; approval is the app's job (biometrics recommended).
4. The phone signs a grant (JWS with the install key) and sends it back. The gateway verifies it (same
   client, same pairing, no extra scopes) and redirects the browser with `code`, `state` and `iss`.
5. The client exchanges the code with its PKCE verifier and `resource`.

## Tokens

- Opaque, 256-bit, stored only as SHA-256 hashes. Access tokens last 1 hour; refresh tokens 90 days and
  rotate on every use. Because every request looks the token up, revocation is immediate.
- Reusing a refresh token or an authorization code revokes the whole connection (theft detection), and the
  phone is told.
- Tokens are bound to one connector (`resource`) and never reach the phone; calls carry only the grant id,
  client id and scopes.

## Revocation

- On the phone: the app sends `grant.sync {revoked}`; tokens are deleted at once.
- If the phone was offline: on its next connection the grant sets differ, the gateway asks for the full
  set, and drops every grant the phone no longer holds.
- By the client: `POST /oauth/revoke`.

## Connecting real clients (needs a public HTTPS gateway)

| Client | Where | OAuth client choice | Redirect URI the gateway must accept |
| --- | --- | --- | --- |
| Claude (claude.ai, desktop, mobile) | Customize → Connectors → Add custom connector | "Use Claude's published identity" (CIMD) or "Register automatically" (DCR) | `https://claude.ai/api/mcp/auth_callback` (and `https://claude.com/api/mcp/auth_callback`) — taken from the client's document or registration |
| ChatGPT (web) | Plugins → Add custom MCP server → OAuth | CIMD preferred, DCR otherwise | `https://chatgpt.com/connector_platform_oauth_redirect` (the gateway returns `iss`, which ChatGPT requires for this stable URI) |
| Claude Code | `claude mcp add --transport http <name> <connector URL>` | DCR | a loopback `http://localhost:<port>/callback` |

Sources: Claude connector docs (claude.com/docs/connectors), OpenAI Apps SDK auth guide
(developers.openai.com/apps-sdk/build/auth), MCP 2026-07-28 authorization.

### Hosting checklist

- Serve the gateway on public HTTPS on port 443. Pass that origin as `--public-url`, because the issuer,
  the connector URL and every OAuth redirect are built from it. Each connector URL is
  `<public-url>/i/<installId>/mcp`.
- The app must be connected and accepting new connections when the agent starts sign-in. Otherwise the
  authorization page asks you to open the app and reload.
- **Allow the agents' user agents through any CDN, WAF or bot filter.** Agent platforms call the gateway
  with more than one user agent. Claude, for example, uses an HTTP library for discovery, sign-in and the
  token exchange, but `Claude-User` for MCP calls after sign-in. A bot or AI-crawler rule that blocks
  `Claude-User` lets the sign-in succeed, but the agent's MCP calls never reach the gateway. Claude.ai then
  reports that it couldn't finish connecting. Allow `/.well-known/*`, `/oauth/*` and `/i/*/mcp` for these
  agents. Tunnels and proxies on shared domains may apply bot rules you can't change. In our testing, a
  shared quick-tunnel domain blocked `Claude-User`. A tunnel that ends TLS on your own machine with no bot
  filter in front, such as Tailscale Funnel, worked.
- `--origin-policy any` (the default) is right for agent platforms. Their servers may send their own
  `Origin`, and every request still needs a bearer token approved on the phone.

### Checking that requests reach the gateway

Every request to a connector URL logs an `mcp.start` event as soon as it arrives. That event and
`mcp.refused` carry coarse classes only, never header values or tokens:

- `ua`: `claude-user`, `claude`, `httpx`, `curl`, `browser`, `other` or `none`
- `auth`: `none`, `bearer` or `other`
- `origin`: `none`, `own`, `listed` or `other`

A healthy Claude connection shows `oauth.token`, then `mcp.start ua=claude-user auth=bearer`, then
`mcp.request` lines. If `oauth.token` is followed by no `mcp.start`, something in front of the gateway
dropped the calls. To test that path without signing in, send a request with the agent's user agent:

```bash
curl -s -o /dev/null -w '%{http_code}\n' -A 'Claude-User' -X POST \
  -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"ping"}' \
  https://gw.example/i/<installId>/mcp
```

The gateway answers `401` and logs `mcp.start ua=claude-user auth=none`. A `403`, a challenge page, or
no `mcp.start` line means the request was blocked before it reached the gateway.
