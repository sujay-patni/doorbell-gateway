import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:doorbell/doorbell.dart';
import 'package:test/test.dart';

const _installId = 'in_0123456789abcdefghijkl';

void main() {
  test('signs set and clear operations for this gateway and generates a fresh nonce', () async {
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    addTearDown(() => server.close(force: true));
    final gateway = Uri.parse('http://127.0.0.1:${server.port}');
    final registration = _registration(gateway);
    final key = P256SoftwareKey.generate();
    final received = <String>[];
    server.listen((request) async {
      expect(request.method, 'PUT');
      expect(request.uri.path, '/v1/installs/$_installId/push');
      expect(request.headers.contentType?.mimeType, 'application/jose');
      received.add(await utf8.decoder.bind(request).join());
      request.response.statusCode = HttpStatus.noContent;
      await request.response.close();
    });

    await updatePushTarget(
      gateway: gateway,
      registration: registration,
      key: key,
      target: const FcmPushTarget('synthetic-fcm'),
    );
    await updatePushTarget(gateway: gateway, registration: registration, key: key, target: null);

    final claims = <Map<String, Object?>>[];
    for (final wire in received) {
      final parts = wire.split('.');
      expect(parts, hasLength(3));
      expect(_decode(parts[0]), {'alg': 'ES256', 'typ': 'doorbell-push+jws'});
      final payload = _decode(parts[1]);
      expect(payload['aud'], gateway.origin);
      expect(payload['installId'], registration.installId);
      final now = DateTime.now().millisecondsSinceEpoch ~/ 1000;
      expect(payload['iat'], inInclusiveRange(now - 60, now));
      expect(_bytes(payload['jti']! as String), hasLength(16));
      expect(_bytes(parts[2]), await key.sign(Uint8List.fromList(utf8.encode('${parts[0]}.${parts[1]}'))));
      claims.add(payload);
    }
    expect(claims.map((payload) => payload['jti']).toSet(), hasLength(2));
    expect(claims.first['target'], {'provider': 'fcm', 'token': 'synthetic-fcm'});
    expect(claims.last.containsKey('target'), isTrue);
    expect(claims.last['target'], isNull);
  });

  test('keeps signed wake targets on the specified secure gateway and ignores redirect bodies', () async {
    final unsafe = Uri.parse('http://untrusted.example.invalid');
    final key = P256SoftwareKey.generate();
    await expectLater(
      updatePushTarget(gateway: unsafe, registration: _registration(unsafe), key: key, target: null),
      throwsArgumentError,
    );

    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    addTearDown(() => server.close(force: true));
    final gateway = Uri.parse('http://127.0.0.1:${server.port}');
    final paths = <String>[];
    server.listen((request) async {
      paths.add(request.uri.path);
      await request.drain<void>();
      request.response
        ..statusCode = HttpStatus.temporaryRedirect
        ..headers.set(HttpHeaders.locationHeader, gateway.resolve('/wrong').toString())
        ..write('synthetic-push-secret');
      await request.response.close();
    });
    await expectLater(
      updatePushTarget(gateway: gateway, registration: _registration(gateway), key: key, target: null),
      throwsA(
        isA<PushEnrollmentException>()
            .having((e) => e.status, 'status', 307)
            .having((e) => e.toString(), 'message', isNot(contains('synthetic-push-secret'))),
      ),
    );
    expect(paths, ['/v1/installs/$_installId/push']);
  });
}

Registration _registration(Uri gateway) => Registration(
  installId: _installId,
  connectorUrl: gateway.resolve('/i/$_installId/mcp'),
  tunnelUrl: gateway.replace(scheme: 'ws', path: '/t/$_installId'),
);

Map<String, Object?> _decode(String value) => jsonDecode(utf8.decode(_bytes(value))) as Map<String, Object?>;
List<int> _bytes(String value) => base64Url.decode(base64Url.normalize(value));
