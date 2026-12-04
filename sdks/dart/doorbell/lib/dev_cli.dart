/// A tiny command line for development apps and examples: `register`, `serve` and `catalog`.
///
/// Stores the install's private key and development token in a local JSON file. For development only;
/// phone apps keep keys in the platform keystore (doorbell_flutter).
library;

import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'doorbell.dart';

/// Runs the development CLI for [catalog]. [name] appears in the usage text.
Future<void> runDevCli(List<String> argv, DoorbellCatalog catalog, {required String name}) async {
  final usage =
      '''
$name — Doorbell development app (synthetic data)

  dart run $name register --gateway http://localhost:8787 [--invite inv_…] [--state .doorbell/$name.json]
      --invite is needed on gateways in invite mode (the default); open gateways ignore it.
  dart run $name serve [--state .doorbell/$name.json] [--approve ask|all|none]
      ask (default): confirm each agent connection here; all: approve every request (tests only).
      While serving, type: accept (open a 10-minute pairing window), grants, revoke <grantId>, revoke-all
  dart run $name catalog            prints the catalog JSON (for doorbell-conformance check)
''';
  final args = _parse(argv);
  final command = argv.isEmpty ? '' : argv.first;
  final statePath = args['state'] ?? '.doorbell/$name.json';

  switch (command) {
    case 'catalog':
      stdout.writeln(const JsonEncoder.withIndent('  ').convert(catalog.toJson()));
    case 'register':
      final gateway = args['gateway'], invite = args['invite'];
      if (gateway == null) return _fail(usage);
      final key = P256SoftwareKey.generate();
      final reg = await registerInstall(gateway: Uri.parse(gateway), invite: invite, appId: catalog.app.id, key: key);
      await _saveState(statePath, gateway: gateway, registration: reg, key: key);
      stdout.writeln(jsonEncode({'installId': reg.installId, 'connectorUrl': '${reg.connectorUrl}'}));
    case 'serve':
      final file = File(statePath);
      if (!file.existsSync()) return _fail('No state at $statePath; run register first.');
      final state = jsonDecode(await file.readAsString()) as Map<String, Object?>;
      final reg = Registration.fromJson(state['registration'] as Map<String, Object?>);
      final key = P256SoftwareKey.fromPrivateJwk(state['key'] as Map<String, Object?>);
      final savedGateway = state['gateway'] as String?;
      final approve = args['approve'] ?? 'ask';
      final grants = FileGrantStore('$statePath.grants.json');
      final lines = stdin.transform(utf8.decoder).transform(const LineSplitter());
      Completer<String>? pendingAnswer;
      void rejectPendingAnswer() {
        final waiting = pendingAnswer;
        if (waiting != null && !waiting.isCompleted) waiting.complete('');
      }

      final tunnel = DoorbellTunnel(
        grants: grants,
        onPairRequest: (r) async {
          if (approve == 'none') return const PairDecision.reject();
          final timeLeft = r.expiresAt.difference(DateTime.now());
          if (timeLeft <= Duration.zero) return const PairDecision.reject();
          stdout.writeln(
            'pair request: ${r.clientName} (${r.registration}) code ${r.code} scopes ${r.scopes.join(' ')}',
          );
          if (approve == 'all') return PairDecision.approve(r.scopes);

          stdout.write('Check the browser shows the same code. Approve? [y/N] ');
          final waiting = pendingAnswer = Completer<String>();
          try {
            final answer = await waiting.future.timeout(timeLeft, onTimeout: () => '');
            return answer.trim().toLowerCase() == 'y' ? PairDecision.approve(r.scopes) : const PairDecision.reject();
          } finally {
            pendingAnswer = null;
          }
        },
        tunnelUrl: reg.tunnelUrl,
        installId: reg.installId,
        key: key,
        // Open gateways forget installs that stay idle; register again with the same key and keep serving.
        onUnknownInstall: savedGateway == null
            ? null
            : () async {
                final next = await registerInstall(gateway: Uri.parse(savedGateway), appId: catalog.app.id, key: key);
                await _saveState(statePath, gateway: savedGateway, registration: next, key: key);
                return next;
              },
        server: DoorbellServer.withGrants(
          catalog,
          grants,
          allowDevelopmentGrant: true,
          onAudit: (e) => stderr.writeln(
            jsonEncode({'audit': e.method, 'name': e.name, 'outcome': e.outcome, 'ms': e.duration.inMilliseconds}),
          ),
        ),
        onEvent: (e) {
          if (e is TunnelDisconnected) rejectPendingAnswer();
          stdout.writeln(switch (e) {
            TunnelConnected(:final catalogPublished) => 'connected (catalog published: $catalogPublished)',
            TunnelDisconnected(:final code, :final reason) => 'disconnected ($code $reason)',
            CatalogRejected(:final problems) => 'catalog rejected: $problems',
            InstallUnknown(:final installId) => 'install unknown to the gateway ($installId)',
            InstallReregistered(:final registration) =>
              'registered again: ${registration.installId} ${registration.connectorUrl}',
          });
        },
      );
      if (approve != 'none') tunnel.acceptNewConnections();
      lines.listen((line) async {
        final waiting = pendingAnswer;
        if (waiting != null && !waiting.isCompleted) {
          return waiting.complete(line);
        }

        final parts = line.trim().split(RegExp(r'\s+'));
        switch (parts.first) {
          case 'accept':
            tunnel.acceptNewConnections();
            stdout.writeln('accepting new connections for 10 minutes');
          case 'grants':
            for (final g in await grants.active()) {
              stdout.writeln('${g.grantId} ${g.clientName} ${g.scopes.join(' ')}');
            }
          case 'revoke' when parts.length == 2:
            await tunnel.revokeGrant(parts[1]);
            stdout.writeln('revoked ${parts[1]}');
          case 'revoke-all':
            for (final g in await grants.active()) {
              await tunnel.revokeGrant(g.grantId);
            }
            stdout.writeln('revoked all');
        }
      }, onDone: rejectPendingAnswer);
      ProcessSignal.sigint.watch().listen((_) async {
        await tunnel.close();
        exit(0);
      });
      await tunnel.run();
    default:
      stdout.write(usage);
  }
}

Future<void> _saveState(
  String path, {
  required String gateway,
  required Registration registration,
  required P256SoftwareKey key,
}) async {
  final file = File(path);
  await file.parent.create(recursive: true);
  // Contains the private key and development token. Never commit it.
  await file.writeAsString(
    jsonEncode({'gateway': gateway, 'registration': registration.toJson(), 'key': key.toPrivateJwk()}),
  );
  if (!Platform.isWindows) await Process.run('chmod', ['600', file.path]);
}

Map<String, String> _parse(List<String> argv) {
  final out = <String, String>{};
  for (var i = 1; i < argv.length - 1; i++) {
    if (argv[i].startsWith('--')) out[argv[i].substring(2)] = argv[++i];
  }
  return out;
}

void _fail(String message) {
  stderr.writeln(message);
  exitCode = 2;
}
