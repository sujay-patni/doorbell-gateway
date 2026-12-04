# Doorbell Tunnel Protocol — version 1 (`tunnel/1`)

Status: draft for M1. Normative words (MUST, SHOULD, MAY) follow RFC 2119.

The tunnel connects one **app install** to its **gateway**. The app opens it (so it works behind NAT and
carrier networks); the gateway uses it to forward agent requests the cached catalog cannot answer.
Machine-readable frame definitions: [`tunnel.schema.json`](tunnel.schema.json).

## 1. Transport

- WebSocket over TLS to `wss://<gateway>/t/<installId>` (plain `ws://` only for `localhost` development).
- Subprotocol `doorbell.tunnel.v1` (`Sec-WebSocket-Protocol`). A gateway MUST refuse other subprotocols.
- Text frames only, UTF-8 JSON, one object per frame. Every frame has `"v": 1` and a type `"t"`.
- Unknown `t`, invalid JSON or a schema violation → the receiver sends `error` (`bad_frame`) and MAY close
  with 4400.

## 2. Handshake

```
app                                   gateway
 │──── WebSocket open ─────────────────►│
 │◄─── challenge {nonce, gw, ts} ───────│  (immediately)
 │──── hello {installId, alg, sig, …} ─►│  verify signature with the install's registered key
 │◄─── welcome {limits, needCatalog} ───│  or close 4401
 │──── catalog.publish (if needed) ────►│
 │◄─── catalog.ack ─────────────────────│
 │◄──► call / result / cancel / ping …  │
```

Signature input (UTF-8, `\n` separated, no trailing newline):

```
doorbell-tunnel-v1
<gw>            the gateway issuer from the challenge, e.g. https://gw.example.dev
<installId>
<nonce>         as sent, base64url
<ts>            decimal, as sent
```

`sig` is base64url (no padding). For `ES256` it is the 64-byte IEEE P1363 `r‖s` ECDSA P-256 / SHA-256
signature (what WebCrypto produces); for `EdDSA` the 64-byte Ed25519 signature. The gateway MUST:
use a fresh 32-byte random nonce per connection; reject a `hello` later than 30 s after the challenge;
reject an `installId` in `hello` that differs from the URL path; close with 4401 on any failure without
saying which check failed.

Only one tunnel per install is live. When a new one completes its handshake, the gateway closes the older
one with 4409 and fails its in-flight calls (the agent reissues them, as MCP requires).

`welcome.needCatalog` is true when the gateway has no catalog with `hello.catalogHash`. The app MUST then
send `catalog.publish`. The gateway validates it (schema + semantic rules, see `app-contract.md`), stores
it only if valid, and answers `catalog.ack` with `problems` (JSON-pointer `path` + message).

## 3. Calls

The gateway answers `server/discover`, `initialize`, `ping` and every list method from the cached catalog.
It forwards only `tools/call` and `resources/read`:

```json
{ "v": 1, "t": "call", "rid": "01JD3…", "deadline": 1763500000000,
  "grant": { "grantId": "g_…", "clientId": "https://claude.ai/…", "clientName": "Claude", "scopes": ["notes:read"] },
  "mcp": { "protocolVersion": "2026-07-28", "method": "tools/call", "name": "notes_list",
           "params": { "name": "notes_list", "arguments": { "limit": 20 } },
           "clientInfo": { "name": "claude-ai", "version": "…" } } }
```

- `mcp` is normalised: the same shape whichever MCP era the agent spoke. The JSON-RPC `id` stays at the
  gateway. `params._meta` is passed through except for `io.modelcontextprotocol/*` keys, which are
  removed (their content appears in `protocolVersion`/`clientInfo`).
- The app answers with `result`: `outcome: "result"` and `result` = the MCP result object **without**
  `resultType` (the gateway adds it when the agent speaks 2026-07-28), or `outcome: "error"` and a
  JSON-RPC `error` object. Tool failures are results with `isError: true`, not errors.
- The app MUST check `grant` itself (grant known, not revoked, scope covers the tool) and refuse
  otherwise, even though the gateway already checked. The phone is the authority.
- After `deadline` the gateway sends `cancel` and answers the agent; a late `result` is dropped.
- At most `limits.maxConcurrent` calls are in flight; further calls wait at the gateway until a slot or
  the deadline.

## 4. Pairing and grants

Agents authorise with standard OAuth 2.1 at the gateway (see `docs/authorization.md`). The phone decides.

### 4.1 Accepting new connections

`accept.set {until}` (app → gw): the app's "Accept new connection" switch. `until` is epoch ms; `0` turns it
off. The gateway refuses to start a pairing for an install whose `until` has passed. Gateways SHOULD cap
`until` at 10 minutes ahead. The state lives at the gateway only while the tunnel is up; a reconnecting app
re-sends it if the switch is still on.

### 4.2 Pairing

```
agent browser ─ GET /oauth/authorize ─► gateway ── pair.request ──► app: shows code, client, scopes
                                                 ◄── pair.result ── user approves (biometric) → signed grant
agent browser ◄─ 302 redirect_uri?code&state&iss
```

`pair.request` (gw → app): `pairId`, `code` (short human code shown on both screens, e.g. `TULIP-42`),
`client` `{clientId, name, uri?, logoUri?, registration: "cimd" | "dcr"}`, `scopes` (requested, all declared
in the catalog), `expiresAt`.

`pair.result` (app → gw): `pairId`, `approved`, and when approved `grant` — a compact JWS (below) whose
scopes are a subset of the requested ones. The gateway MUST verify the signature with the install key and
that `installId`, `clientId` and `pairId` match the pending pairing.

### 4.3 Grants

A grant is a compact JWS (RFC 7515) signed by the install key, `alg` = the install's algorithm, header
`{"alg":"ES256","typ":"doorbell-grant+jws"}`, payload:

```json
{ "grantId": "g_…", "installId": "in_…", "clientId": "https://claude.ai/…", "scopes": ["notes:read"],
  "createdAt": 1763500000000, "pairId": "p_…" }
```

The gateway stores grants and their tokens; it can neither create nor widen one. Every `call` carries the
grant id, client id and scopes, and the app MUST refuse grants it does not hold.

`grant.sync` (both directions):

- app → gw `{revoked: [grantId…]}`: the user revoked these. The gateway deletes their tokens at once.
- app → gw `{grants: [jws…]}`: the full set the phone holds, sent after `welcome.needGrants`. The gateway
  revokes any grant it holds that is not in the set (the phone is the authority) and stores listed grants
  it lacks after verifying them.
- gw → app `{revoked: [grantId…]}`: the gateway revoked a grant (refresh-token reuse, token revocation by
  the client). The app SHOULD mark it revoked.

`hello.grantsHash` is `sha256:` + hex SHA-256 of the sorted active grant ids joined by `\n` (empty set: hash
of the empty string). `welcome.needGrants` is true when the gateway's hash differs.

## 5. Liveness

`ping`/`pong` with `ts` (ms). The app SHOULD ping every 60 s. The gateway closes an idle tunnel (no calls)
after `limits.idleCloseMs` with `bye {reason: "idle"}`; the app reconnects when woken or opened.

## 6. Registration (HTTPS, not tunnel)

The app generates its install key on the device. It registers in two steps.

`POST /v1/installs/challenge` → `201 {"challenge": "rch_…", "expiresAt", "registration": "invite" | "open"}`.
The challenge is single-use and valid for 5 minutes.

`POST /v1/installs`

```json
{ "invite": "inv_…", "appId": "org.example.notes", "alg": "ES256",
  "publicKeyJwk": { "kty": "EC", "crv": "P-256", "x": "…", "y": "…" },
  "challenge": "rch_…", "sig": "<base64url signature>" }
```

`sig` is the install key's signature (ES256 as raw `r‖s`, or EdDSA) over these lines joined by `\n`:
`doorbell-register-v1`, the gateway issuer, the challenge, `appId`, `alg`, the key's `x`, and its `y`
(empty for EdDSA). This proves that the app holds the private key it registers. A copied or replayed
request fails because the challenge has already been used.

→ `201 {"installId", "connectorUrl", "tunnelUrl"}`. In development mode the response also carries
`devToken`, a bearer token for the connector URL.

The gateway's **registration mode** decides the rest:

- **`invite`** (the default): `invite` is required, is single-use, and is consumed only after the signature
  is verified.
- **`open`**: no invite is needed, and one that is sent is ignored.

In both modes an operator may restrict registration to listed app IDs.

| Error | Status | Meaning |
| --- | --- | --- |
| `invalid_request`, `invalid_key` | 400 | Malformed body or key |
| `invite_required`, `invalid_invite` | 403 | Invite mode: no invite, or it is unknown, used or expired |
| `app_not_allowed` | 403 | The app ID is not on the operator's list |
| `invalid_challenge` | 403 | Unknown, expired or already used challenge |
| `invalid_signature` | 403 | The signature does not verify with the registered key |
| `rate_limited` | 429 | Too many registrations or challenges from this client IP, or in total; `Retry-After` is in seconds |

Gateways may delete an install whose tunnel has not connected for a long time (by default after 30 days
in `open` mode; off in `invite` mode). The next handshake for that install is closed with **4404**. The app
then registers again with the same key and receives a new `installId` and connector URL. Grants for the
old install are gone; agents must be connected again.

## 7. Close codes

| Code | Meaning |
| --- | --- |
| 4400 | Protocol error (bad frame, schema violation) |
| 4401 | Authentication failed |
| 4404 | Unknown install |
| 4408 | Handshake timeout |
| 4409 | Replaced by a newer connection for the same install |
| 4413 | Frame too large |
| 4429 | Rate limited |

## 8. Defaults (sent in `welcome.limits`)

| Limit | Default |
| --- | --- |
| `maxFrameBytes` | 2 MiB |
| `maxConcurrent` | 8 |
| `callTimeoutMs` | 30 000 |
| `approvalTimeoutMs` | 60 000 |
| `idleCloseMs` | 180 000 |

## 9. Privacy

A gateway MUST NOT store or log `call.mcp.params` or `result` contents. It MAY log frame type, `rid`,
method, tool name, outcome, sizes and timings.
