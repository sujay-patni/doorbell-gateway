import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:doorbell/doorbell.dart';
import 'package:test/test.dart';

void main() {
  test('a rejected catalog leaves the tunnel disconnected and a new handshake can become ready', () async {
    final http = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    final gateway = 'http://127.0.0.1:${http.port}';
    var connections = 0;
    final wakeReasons = <Object?>[];
    http.listen((request) async {
      final socket = await WebSocketTransformer.upgrade(request, protocolSelector: (_) => 'doorbell.tunnel.v1');
      final accepted = ++connections > 1;
      socket.add(jsonEncode({'v': 1, 't': 'challenge', 'gw': gateway, 'nonce': 'synthetic', 'ts': 0}));
      socket.listen((message) {
        final frame = jsonDecode(message as String) as Map<String, Object?>;
        switch (frame['t']) {
          case 'hello':
            wakeReasons.add((frame['wake'] as Map<String, Object?>)['reason']);
            socket.add(jsonEncode({'v': 1, 't': 'welcome', 'needCatalog': true}));
          case 'catalog.publish':
            socket.add(jsonEncode({'v': 1, 't': 'catalog.ack', 'accepted': accepted}));
        }
      });
    });

    final events = <TunnelEvent>[];
    final ready = Completer<void>();
    final tunnel = DoorbellTunnel(
      tunnelUrl: Uri.parse('ws://127.0.0.1:${http.port}/t/synthetic'),
      installId: 'synthetic',
      key: P256SoftwareKey.generate(),
      server: DoorbellServer(
        catalog: DoorbellCatalog(
          app: const AppInfo(id: 'dev.doorbell.test', name: 'Synthetic', version: '1.0.0'),
          scopes: const [],
          tools: const [],
        ),
        checkGrant: (_) => false,
      ),
      onEvent: (event) {
        events.add(event);
        if (event is TunnelConnected) ready.complete();
      },
    );
    addTearDown(() async {
      await tunnel.close();
      await http.close(force: true);
    });

    await expectLater(tunnel.connect(), throwsStateError);
    expect(tunnel.isConnected, isFalse);
    expect(events.whereType<CatalogRejected>(), hasLength(1));
    expect(events.whereType<TunnelConnected>(), isEmpty);

    final running = tunnel.run(initialWakeReason: 'push');
    await ready.future;
    expect(tunnel.isConnected, isTrue);
    expect(events.whereType<TunnelConnected>(), hasLength(1));
    expect(wakeReasons, ['user', 'push']);
    await tunnel.close();
    await running;
  });
}
