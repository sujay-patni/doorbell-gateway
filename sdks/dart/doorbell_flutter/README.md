# Doorbell Flutter

Use `showDoorbellPairingDialog` from the host app's `DoorbellTunnel.onPairRequest` callback. Pass the
app's catalog scopes and a foreground context. The authentication callback must return true only after
successful device biometrics.

```dart
onPairRequest: (request) => showDoorbellPairingDialog(
  context,
  request: request,
  scopes: catalog.scopes,
  authenticate: authenticateWithDeviceBiometrics,
),
```

Use `DoorbellConnections` to display the connector URL, pairing switch and active grants. Feed it
`tunnel.isConnected`, `tunnel.isAccepting` and the current grants from the device store. Wire the switch to
`tunnel.acceptNewConnections()` or `tunnel.stopAccepting()`, and revoke with `tunnel.revokeGrant(grantId)`.
Refresh the host state when the tunnel or grants change, and when the pairing window expires.

Run the Flutter package's checks from this directory with `flutter pub get`, `flutter analyze` and
`flutter test`. The Flutter package resolves its dependencies separately from the pure Dart workspace.

On Android, use a `FlutterFragmentActivity` with an AppCompat theme and pass
`authenticateWithAndroidBiometrics` as the authentication callback. Cancel the outstanding system prompt when the pairing dialog
closes. `AndroidInstallKey.load(create: true)` creates the app install's non-exportable
P-256 key. Use `create: false` when a registration exists. `AndroidRegistrationStore` and
`AndroidGrantStore` persist registration and grants with Android Keystore AES-GCM in
backup-excluded app storage. Use one Flutter isolate to own the registration and grants.
To connect, call `registerAndroidInstall(gateway: …, appId: …)`. It creates or reuses the Keystore key,
registers it with a signed challenge, checks the gateway URLs and saves the registration. Open gateways
need no invite. On invite-only gateways it throws `InviteRequired`, so show an invite field only then.
Pass `onUnknownInstall: () => reregisterAndroidInstall(previous: registration, appId: …)` to
`DoorbellTunnel`, so an install the gateway forgot (idle expiry) registers again with the same key.
Then show the new connector URL from the `InstallReregistered` event.

See the [Android notes example](../../../examples/flutter_notes_app/) for the complete wiring.
