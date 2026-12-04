# Gateway wake providers

Doorbell can ask a configured installation to reconnect when an authorized tool call
or resource read finds its tunnel offline. Catalog discovery continues to use the
gateway cache. The wake attempt and reconnect wait share one budget of up to 15 seconds.
Once the phone connects, Doorbell forwards the original call through its signed tunnel.
The tunnel keeps its existing three-minute idle policy.

## Operator configuration

The default is foreground-only access with the None provider. To configure wakes,
supply the same optional `DOORBELL_WAKE_CONFIG` JSON value to Node `doorbell serve` in
its private environment or to the Worker as a secret binding. Keep it out of source,
test fixtures and command logs. Development `doorbell dev` stays in foreground-only mode.

An operator can provide default recipient mappings and opt apps into signed
enrollment. An installation must exist in the registry and its app ID must match
the mapping or enrollment policy. The gateway looks up recipients by install, with
no destination or credentials taken from MCP calls.

```json
{
  "fcmProfiles": {
    "dev.example.notes": {
      "projectId": "example-wake-project",
      "clientEmail": "placeholder@example.invalid",
      "privateKey": "REPLACE_IN_PRIVATE_CONFIGURATION"
    }
  },
  "unifiedPush": {
    "origins": ["https://push.example.invalid"],
    "enrollmentPrefixes": ["https://push.example.invalid/subscriptions/"]
  },
  "enrollmentAppIds": ["dev.example.notes"],
  "recipients": [
    {
      "installId": "in_fcm_placeholder",
      "appId": "dev.example.notes",
      "provider": "fcm",
      "token": "REPLACE_IN_PRIVATE_CONFIGURATION"
    },
    {
      "installId": "in_up_placeholder",
      "appId": "dev.example.notes",
      "provider": "unifiedpush",
      "endpoint": "https://push.example.invalid/placeholder",
      "p256dh": "REPLACE_IN_PRIVATE_CONFIGURATION",
      "auth": "REPLACE_IN_PRIVATE_CONFIGURATION"
    }
  ]
}
```

- **FCM.** Each app profile supplies its Firebase project ID and service account
  email and PKCS#8 PEM key. The gateway requests an OAuth token scoped to Firebase
  Messaging and posts through the fixed HTTP v1 endpoint. The only data field is
  `wake: connect`. The Android priority and TTL are transport metadata.
  Android high-priority delivery remains subject to Firebase background and
  user-visible notification behavior.
  [FCM HTTP v1](https://firebase.google.com/docs/cloud-messaging/send/v1-api)
  · [Android priority](https://firebase.google.com/docs/cloud-messaging/android-message-priority)
- **UnifiedPush.** Each recipient supplies an endpoint and its receiver P-256
  public key and 16-byte authentication secret in base64url. The gateway posts
  an encrypted `connect` signal with a short TTL. Configure only trusted exact
  HTTPS origins. For signed enrollment, configure a dedicated subscription path
  prefix on one of those origins. The enrolled endpoint must append a single
  URL-safe opaque path segment, with no query or fragment. Use a distributor
  whose DNS and entire configured subscription path you trust. The delivery
  request refuses redirects. Distributors requiring VAPID can
  use `unifiedPush.vapid` with a P-256 private JWK in `privateKey` and an operator
  `subject` using `mailto:` or `https:`.
  [UnifiedPush encryption](https://unifiedpush.org/developers/intro/)
  · [RFC 8291](https://www.rfc-editor.org/rfc/rfc8291.html)
  · [RFC 8292](https://www.rfc-editor.org/rfc/rfc8292.html)

SQLite allows up to 30 wake attempts per installation per rolling hour and one
attempt every 15 seconds. Missing configuration, denied quota and provider errors
leave the bounded tunnel wait available for a foreground connection. Gateway wake
events contain installation ID, provider and outcome. Recipient URLs, credentials,
call arguments and replies stay out of these events.

## Install-signed enrollment and rotation

After registration, call the Dart SDK's `updatePushTarget` with the original install
key, the gateway URL and a `FcmPushTarget` or `UnifiedPushTarget`. Call it again
with the replacement target when the provider rotates its destination. A null
target clears the wake address, including any operator default for that install.
In open registration mode, the operator's enrollment allowlist checks the
registered app ID and the install key proves control of the install.

`PUT /v1/installs/{id}/push` accepts a compact JWS body with media type
`application/jose`. Its protected header has `alg` set to the install key
algorithm and `typ` set to `doorbell-push+jws`. Its signed claims are `aud`
(the gateway issuer), `installId`, `iat` (Unix seconds), `jti` (16 random bytes
in unpadded base64url), and `target`. The target is null or one of
`{"provider":"fcm","token":"..."}` and
`{"provider":"unifiedpush","endpoint":"...","p256dh":"...","auth":"..."}`.
The gateway accepts messages up to 60 seconds old and tolerates 5 seconds of
future clock skew. Each accepted nonce is consumed in the same transaction as
the target change. The install may update at most 30 times per rolling hour.
Success returns HTTP 204. Replays and updates issued before the most recently
accepted timestamp return 409. Updates issued in the same second apply in
accepted order. The existing delivery budget
applies across all rotations. The gateway reevaluates the operator policy before
dispatch. Protect the registry database and its backups as secrets because
delivery needs the current address and subscription material.

Initial registration covers the existing signed challenge fields. The app enrolls
its wake target with the separate signed request once it has an install ID.

## Android client handoff

The Flutter SDK defaults to foreground-only access. The example closes its tunnel
when the app goes into the background and reconnects with its stored registration
when visible. It builds from the stock Android project without a Firebase file.

An app with a provider adapter can pass its FCM data map to
`DoorbellWakeSignal.offerFcmData`, or the decrypted UnifiedPush bytes to `DoorbellWakeSignal.offerUnifiedPushMessage`.
These in-app entry points accept only the gateway's fixed signal. The process
holds at most one pending indication for 15 seconds. The Flutter bridge checks
freshness again on receipt. It passes the indication to the host without any
provider fields.

Pass `androidWakeSignals` as the coordinator's optional signal stream when the host
is enrolled and allows background access. The coordinator starts a tunnel using
the host's existing registration and key with a push reason. Background work
gets a three-minute session. A foreground app takes over that tunnel if it
returns while the session is active. The notes example accepts the optional
stream if built with `--dart-define=DOORBELL_ANDROID_WAKE=true` alongside a host-supplied native provider
adapter. Pairing still requires the visible app and its biometric approval.

Provider adapters own OS-backed scheduling and engine startup on Android. This
in-process handoff covers a running engine, or one the app starts during the
indication's lifetime. It does not configure a distributor, schedule work, or
start an activity or foreground service. Background startup is subject to the
platform restrictions and the effective provider message priority.
[Android background start rules](https://developer.android.com/develop/background-work/services/fgs/restrictions-bg-start)
· [FCM delivery priority](https://firebase.google.com/docs/cloud-messaging/android-message-priority)

## Verification status

Local provider tests inspect synthetic HTTP requests and decrypt the UnifiedPush
payload. Gateway tests cover the reconnect deadline and default offline behavior.
Java and Flutter tests cover exact signal admission, coalescing, expiry, default
foreground access and bounded handoff. Node and Worker tests cover signed updates
and replay protection. Provider receivers and OS-backed scheduling, actual
FCM/distributor delivery, and latency measurements remain pending.
