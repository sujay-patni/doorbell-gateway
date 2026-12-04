# Doorbell Notes

An Android example with a read-only `list_notes` tool and two synthetic notes. It keeps an
install key in Android Keystore and stores device grants outside Android backups.

Use a running Doorbell gateway. Open Doorbell Notes, enter the gateway origin and tap **Connect**,
then copy the connector URL. An open gateway (`--registration open`) needs nothing else. An invite-only
gateway makes the app ask for its operator's invite. Build with
`--dart-define=DOORBELL_GATEWAY=https://…` to preset the gateway address. If the gateway deletes the
install after 30 idle days, the app registers again and shows a new connector URL. Turn on **Accept new connection**,
start OAuth pairing in the client, match the code, select **Read notes**, and approve with
an enrolled Android biometric. The client's next tool call should return the sample notes.
Use the revoke action beside the connection to remove access.

For a disposable debug emulator, run the gateway on host loopback and forward its local
port with `adb reverse`. Use `http://127.0.0.1:8787` on both sides
when the gateway advertises that origin. Release builds require HTTPS. The app serves
while it is open. Background push wake needs a host-supplied
provider adapter; see [gateway wake configuration](../../docs/wake.md).

From this directory, run `flutter pub get`, `flutter analyze`, `flutter test` and
`flutter build apk --debug`. The debug package is `dev.doorbell.example.flutter_notes_app`.
