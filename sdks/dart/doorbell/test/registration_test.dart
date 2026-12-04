import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:doorbell/doorbell.dart';
import 'package:test/test.dart';

DoorbellServer _server() => DoorbellServer(
  catalog: DoorbellCatalog(
    app: const AppInfo(id: 'dev.doorbell.test', name: 'Synthetic', version: '1.0.0'),
    scopes: const [],
    tools: const [],
  ),
  checkGrant: (_) => false,
);

void main() {
  test(
    'registration fetches a challenge and sends it with a signature, without an invite when none is given',
    () async {
      final http = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      addTearDown(() => http.close(force: true));
      final bodies = <Map<String, Object?>>[];
      http.listen((request) async {
        final body = await utf8.decoder.bind(request).join();
        request.response.statusCode = 201;
        request.response.headers.contentType = ContentType.json;
        if (request.uri.path == '/v1/installs/challenge') {
          request.response.write(jsonEncode({'challenge': 'rch_synthetic', 'expiresAt': 0, 'registration': 'open'}));
        } else {
          bodies.add(jsonDecode(body) as Map<String, Object?>);
          request.response.write(
            jsonEncode({
              'installId': 'in_synthetic',
              'connectorUrl': 'http://127.0.0.1:${http.port}/i/in_synthetic/mcp',
              'tunnelUrl': 'ws://127.0.0.1:${http.port}/t/in_synthetic',
            }),
          );
        }
        await request.response.close();
      });

      final key = P256SoftwareKey.generate();
      final reg = await registerInstall(
        gateway: Uri.parse('http://127.0.0.1:${http.port}'),
        appId: 'dev.doorbell.test',
        key: key,
      );
      expect(reg.installId, 'in_synthetic');
      final body = bodies.single;
      expect(body.containsKey('invite'), isFalse);
      expect(body['challenge'], 'rch_synthetic');
      expect(body['appId'], 'dev.doorbell.test');
      expect(body['publicKeyJwk'], key.publicJwk);
      expect(body['sig'], isA<String>());
      expect(base64Url.decode(base64Url.normalize(body['sig']! as String)), hasLength(64));
    },
  );

  test('the signed message binds gateway, challenge, app and key', () {
    expect(
      registrationMessage(
        issuer: issuerOf(Uri.parse('https://gw.example:443/')),
        challenge: 'rch_1',
        appId: 'dev.doorbell.test',
        alg: 'ES256',
        publicJwk: const {'x': 'X', 'y': 'Y'},
      ),
      'doorbell-register-v1\nhttps://gw.example\nrch_1\ndev.doorbell.test\nES256\nX\nY',
    );
    expect(issuerOf(Uri.parse('ws://127.0.0.1:8787/t/in_1')), 'http://127.0.0.1:8787');
  });

  test('registration errors carry the gateway error code', () async {
    final http = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    addTearDown(() => http.close(force: true));
    http.listen((request) async {
      await request.drain<void>();
      request.response
        ..statusCode = 429
        ..write(jsonEncode({'error': 'rate_limited'}));
      await request.response.close();
    });
    await expectLater(
      registerInstall(
        gateway: Uri.parse('http://127.0.0.1:${http.port}'),
        appId: 'dev.doorbell.test',
        key: P256SoftwareKey.generate(),
      ),
      throwsA(isA<RegistrationException>().having((e) => e.code, 'code', 'rate_limited')),
    );
  });

  group('unknown install (close 4404)', () {
    late HttpServer http;
    late String gateway;
    final paths = <String>[];

    setUp(() async {
      paths.clear();
      http = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      gateway = 'http://127.0.0.1:${http.port}';
      http.listen((request) async {
        paths.add(request.uri.path);
        final socket = await WebSocketTransformer.upgrade(request, protocolSelector: (_) => 'doorbell.tunnel.v1');
        if (request.uri.path == '/t/in_old') {
          await socket.close(4404, 'Unknown install');
          return;
        }
        socket.add(jsonEncode({'v': 1, 't': 'challenge', 'gw': gateway, 'nonce': 'n', 'ts': 0}));
        socket.listen((message) {
          final frame = jsonDecode(message as String) as Map<String, Object?>;
          if (frame['t'] == 'hello') socket.add(jsonEncode({'v': 1, 't': 'welcome', 'needCatalog': false}));
        });
      });
    });
    tearDown(() => http.close(force: true));

    test('registers again through onUnknownInstall, moves to the new install and drops old grants', () async {
      final grants = MemoryGrantStore();
      await grants.put(
        StoredGrant(
          grantId: 'g_old',
          clientId: 'c',
          clientName: 'Client',
          scopes: const [],
          createdAt: DateTime.now(),
          jws: 'x.y.z',
        ),
      );
      final events = <TunnelEvent>[];
      final connected = Completer<void>();
      late final DoorbellTunnel tunnel;
      tunnel = DoorbellTunnel(
        tunnelUrl: Uri.parse('ws://127.0.0.1:${http.port}/t/in_old'),
        installId: 'in_old',
        key: P256SoftwareKey.generate(),
        server: _server(),
        grants: grants,
        onUnknownInstall: () async => Registration(
          installId: 'in_new',
          connectorUrl: Uri.parse('$gateway/i/in_new/mcp'),
          tunnelUrl: Uri.parse('ws://127.0.0.1:${http.port}/t/in_new'),
        ),
        onEvent: (e) {
          events.add(e);
          if (e is TunnelConnected && !connected.isCompleted) connected.complete();
        },
      );
      addTearDown(tunnel.close);
      unawaited(tunnel.run());
      await connected.future.timeout(const Duration(seconds: 20));

      expect(tunnel.installId, 'in_new');
      expect(tunnel.isConnected, isTrue);
      expect(paths, ['/t/in_old', '/t/in_new']);
      expect(events.whereType<InstallUnknown>().single.installId, 'in_old');
      expect(events.whereType<InstallReregistered>().single.registration.installId, 'in_new');
      expect(await grants.active(), isEmpty);
    });

    test('without onUnknownInstall the tunnel stops instead of retrying', () async {
      final events = <TunnelEvent>[];
      final tunnel = DoorbellTunnel(
        tunnelUrl: Uri.parse('ws://127.0.0.1:${http.port}/t/in_old'),
        installId: 'in_old',
        key: P256SoftwareKey.generate(),
        server: _server(),
        onEvent: events.add,
      );
      await tunnel.run().timeout(const Duration(seconds: 20));
      expect(paths, ['/t/in_old']);
      expect(events.whereType<InstallUnknown>(), hasLength(1));
    });

    test('refuses a new registration on another gateway', () async {
      final tunnel = DoorbellTunnel(
        tunnelUrl: Uri.parse('ws://127.0.0.1:${http.port}/t/in_old'),
        installId: 'in_old',
        key: P256SoftwareKey.generate(),
        server: _server(),
        onUnknownInstall: () async => Registration(
          installId: 'in_new',
          connectorUrl: Uri.parse('https://elsewhere.example/i/in_new/mcp'),
          tunnelUrl: Uri.parse('wss://elsewhere.example/t/in_new'),
        ),
      );
      await tunnel.run().timeout(const Duration(seconds: 20));
      expect(tunnel.installId, 'in_old');
      expect(paths, ['/t/in_old']);
    });
  });
}
