import 'dart:async';

import 'package:doorbell/doorbell.dart';
import 'package:doorbell_flutter/doorbell_flutter.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';

import 'notes.dart';

void main() => runApp(const NotesApp());

class NotesApp extends StatelessWidget {
  const NotesApp({super.key, this.register = registerInstall});

  /// How the app registers with a gateway; tests replace it.
  final InstallRegistrar register;

  @override
  Widget build(BuildContext context) => MaterialApp(
    title: 'Doorbell Notes',
    theme: ThemeData(colorScheme: ColorScheme.fromSeed(seedColor: const Color(0xff145c52))),
    home: _NotesHome(register: register),
  );
}

class _NotesHome extends StatefulWidget {
  const _NotesHome({required this.register});

  final InstallRegistrar register;

  @override
  State<_NotesHome> createState() => _NotesHomeState();
}

class _NotesHomeState extends State<_NotesHome> with WidgetsBindingObserver {
  static const _window = Duration(minutes: 10);
  static const _registrationStore = AndroidRegistrationStore();
  static const _androidWakeEnabled = bool.fromEnvironment('DOORBELL_ANDROID_WAKE');
  late final _wake = DoorbellWakeCoordinator(
    createTunnel: _createTunnel,
    signals: _androidWakeEnabled ? androidWakeSignals : null,
    onFailure: () {
      if (mounted) setState(() => _error = 'Could not open the Doorbell connection.');
    },
  );

  /// A gateway the app connects to by default, e.g. `--dart-define=DOORBELL_GATEWAY=https://gw.example`.
  static const _presetGateway = String.fromEnvironment('DOORBELL_GATEWAY');
  late final _grants = AndroidGrantStore(onChanged: () => unawaited(_refreshGrants()));
  final _gateway = TextEditingController(text: _presetGateway);
  final _invite = TextEditingController();

  /// Open gateways need no invite; the field appears only when the gateway asks for one.
  bool _needsInvite = false;
  DoorbellTunnel? _tunnel;
  Registration? _registration;
  InstallKey? _key;
  List<StoredGrant> _activeGrants = [];
  Timer? _expiry;
  bool _busy = true;
  bool _loadFailed = false;
  String? _error;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    unawaited(_wake.setForeground(_foreground));
    unawaited(_load());
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _expiry?.cancel();
    _gateway.dispose();
    _invite.dispose();
    unawaited(_wake.dispose());
    super.dispose();
  }

  static bool _visible(AppLifecycleState? state) =>
      state == AppLifecycleState.resumed || state == AppLifecycleState.inactive;

  bool get _foreground => _visible(WidgetsBinding.instance.lifecycleState);

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    final foreground = _visible(state);
    if (!foreground) {
      _expiry?.cancel();
      _tunnel?.stopAccepting();
    }
    unawaited(_wake.setForeground(foreground));
  }

  Future<void> _load() async {
    try {
      final registration = await _registrationStore.load();
      if (registration != null) {
        final key = await AndroidInstallKey.load(create: false);
        final grants = await _grants.active();
        if (!mounted) return;
        _activeGrants = grants;
        _useRegistration(registration, key);
      }
    } catch (_) {
      if (!mounted) return;
      _loadFailed = true;
      _error = 'Could not open the device’s Doorbell data.';
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _register() async {
    if (_busy) return;
    final gateway = Uri.tryParse(_gateway.text.trim());
    final invite = _invite.text.trim();
    if (gateway == null || !_validGateway(gateway)) {
      setState(() => _error = 'Enter an HTTPS gateway address.');
      return;
    }
    if (_needsInvite && invite.isEmpty) {
      setState(() => _error = 'Enter the invite code from the gateway operator.');
      return;
    }
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final registration = await registerAndroidInstall(
        gateway: gateway,
        appId: notesCatalog.app.id,
        invite: _needsInvite ? invite : null,
        register: widget.register,
      );
      final key = await AndroidInstallKey.load(create: false);
      if (!mounted) return;
      _invite.clear();
      _needsInvite = false;
      _useRegistration(registration, key);
    } on InviteRequired catch (e) {
      if (mounted) {
        _needsInvite = true;
        _error = e.invalid
            ? 'That invite code was not accepted. Check it with the gateway operator.'
            : 'This gateway needs an invite code from its operator.';
      }
    } catch (_) {
      if (mounted) _error = 'Could not register. Check the gateway address, then try again.';
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  void _useRegistration(Registration registration, InstallKey key) {
    _registration = registration;
    _key = key;
    unawaited(_wake.setForeground(_foreground));
  }

  DoorbellTunnel? _createTunnel() {
    final registration = _registration;
    final key = _key;
    if (!mounted || registration == null || key == null) return null;
    final tunnel = DoorbellTunnel(
      tunnelUrl: registration.tunnelUrl,
      installId: registration.installId,
      key: key,
      grants: _grants,
      server: DoorbellServer.withGrants(notesCatalog, _grants),
      onPairRequest: _approve,
      canSendCall: (_) => mounted && _wake.available,
      canSendPairApproval: (_, _) => mounted && _foreground,
      // Re-register only while visible, when the user can see the new connector URL.
      onUnknownInstall: () async => _foreground
          ? reregisterAndroidInstall(previous: _registration!, appId: notesCatalog.app.id, register: widget.register)
          : null,
      onEvent: (event) {
        if (!mounted) return;
        setState(() {
          switch (event) {
            case InstallReregistered(:final registration):
              _registration = registration;
              _activeGrants = [];
              _error =
                  'The gateway had forgotten this app, so it connected again with a new connector URL. '
                  'Add the new URL to your agents.';
            case InstallUnknown():
              _error = 'The gateway no longer knows this app.';
            default:
              break;
          }
        });
      },
    );
    setState(() => _tunnel = tunnel);
    return tunnel;
  }

  Future<PairDecision> _approve(PairRequest request) async {
    if (!mounted || WidgetsBinding.instance.lifecycleState != AppLifecycleState.resumed) {
      return const PairDecision.reject();
    }
    try {
      return await showDoorbellPairingDialog(
        context,
        request: request,
        scopes: notesCatalog.scopes,
        authenticate: authenticateWithAndroidBiometrics,
      );
    } finally {
      await cancelAndroidBiometrics();
    }
  }

  void _setAccepting(bool enabled) {
    final tunnel = _tunnel;
    if (tunnel == null) return;
    _expiry?.cancel();
    if (enabled) {
      tunnel.acceptNewConnections(_window);
      _expiry = Timer(_window, () {
        if (mounted) _setAccepting(false);
      });
    } else {
      tunnel.stopAccepting();
    }
    setState(() {});
  }

  Future<void> _refreshGrants() async {
    try {
      final grants = await _grants.active();
      if (!mounted) return;
      setState(() {
        _activeGrants = grants;
        _error = null;
      });
    } catch (_) {
      if (mounted) setState(() => _error = 'Could not read connections from this device.');
    }
  }

  @override
  Widget build(BuildContext context) {
    final registration = _registration;
    final tunnel = _tunnel;
    return Scaffold(
      appBar: AppBar(title: const Text('Doorbell Notes'), centerTitle: true),
      body: SafeArea(
        child: ListView(
          padding: const EdgeInsets.all(16),
          children: [
            if (registration != null && tunnel != null) ...[
              DoorbellConnections(
                connectorUrl: registration.connectorUrl,
                connected: tunnel.isConnected,
                accepting: tunnel.isAccepting,
                grants: _activeGrants,
                scopes: notesCatalog.scopes,
                onAcceptingChanged: _setAccepting,
                onRevoke: tunnel.revokeGrant,
              ),
              if (!_androidWakeEnabled) const Text('Keep this app open for agent connections.'),
            ] else if (_busy)
              const Center(child: CircularProgressIndicator())
            else if (!_loadFailed) ...[
              Text('Connect to a gateway', style: Theme.of(context).textTheme.titleLarge),
              const SizedBox(height: 12),
              TextField(
                controller: _gateway,
                decoration: const InputDecoration(labelText: 'Gateway URL', border: OutlineInputBorder()),
                keyboardType: TextInputType.url,
                autocorrect: false,
              ),
              const SizedBox(height: 12),
              if (_needsInvite) ...[
                TextField(
                  controller: _invite,
                  decoration: const InputDecoration(labelText: 'Invite code', border: OutlineInputBorder()),
                  autocorrect: false,
                  obscureText: true,
                ),
                const SizedBox(height: 12),
              ],
              FilledButton(onPressed: _register, child: const Text('Connect')),
            ],
            if (_error case final message?)
              Padding(
                padding: const EdgeInsets.symmetric(vertical: 12),
                child: Semantics(
                  liveRegion: true,
                  child: Text(message, style: TextStyle(color: Theme.of(context).colorScheme.error)),
                ),
              ),
            const SizedBox(height: 24),
            Text('Sample notes', style: Theme.of(context).textTheme.titleLarge),
            const SizedBox(height: 8),
            for (final note in notes) ListTile(title: Text(note.title), subtitle: Text(note.text)),
          ],
        ),
      ),
    );
  }
}

bool _validGateway(Uri gateway) {
  final secure = gateway.scheme == 'https';
  final localDebug = kDebugMode && gateway.scheme == 'http' && const {'localhost', '127.0.0.1'}.contains(gateway.host);
  return (secure || localDebug) &&
      gateway.host.isNotEmpty &&
      gateway.userInfo.isEmpty &&
      (gateway.path.isEmpty || gateway.path == '/') &&
      !gateway.hasQuery &&
      !gateway.hasFragment;
}
