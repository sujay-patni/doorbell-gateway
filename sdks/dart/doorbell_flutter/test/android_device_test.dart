import 'dart:convert';

import 'package:doorbell/doorbell.dart';
import 'package:doorbell_flutter/doorbell_flutter.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  const channel = MethodChannel('dev.doorbell/android');
  final messenger = TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
  final records = <String, String>{};
  final keyRequests = <bool>[];
  final biometricResults = <bool?>[];
  var failNextWrite = false;
  var cancelled = false;

  setUp(() {
    records.clear();
    keyRequests.clear();
    biometricResults.clear();
    failNextWrite = false;
    cancelled = false;
    messenger.setMockMethodCallHandler(channel, (call) async {
      final args = call.arguments as Map<Object?, Object?>?;
      switch (call.method) {
        case 'loadInstallKey':
          keyRequests.add(args!['create'] as bool);
          return {'kty': 'EC', 'crv': 'P-256', 'x': 'public-x', 'y': 'public-y'};
        case 'sign':
          expect(args!['message'], [1, 2, 3]);
          return Uint8List(64);
        case 'read':
          return records[args!['slot'] as String];
        case 'write':
          if (failNextWrite) {
            failNextWrite = false;
            throw PlatformException(code: 'doorbell_storage');
          }
          records[args!['slot'] as String] = args['value'] as String;
          return null;
        case 'authenticate':
          return biometricResults.removeAt(0);
        case 'cancelAuthentication':
          cancelled = true;
          return null;
        default:
          throw MissingPluginException(call.method);
      }
    });
  });
  tearDown(() => messenger.setMockMethodCallHandler(channel, null));

  StoredGrant grant(String id) => StoredGrant(
    grantId: id,
    clientId: 'example-client',
    clientName: 'Example',
    scopes: const ['notes:read'],
    createdAt: DateTime.utc(2026),
    jws: 'synthetic-jws',
  );

  test('creates or opens the install key and uses the native ES256 signer', () async {
    final key = await AndroidInstallKey.load(create: true);
    final restored = await AndroidInstallKey.load(create: false);

    expect(keyRequests, [true, false]);
    expect(key.alg, 'ES256');
    expect(key.publicJwk, restored.publicJwk);
    expect(key.publicJwk, isNot(contains('d')));
    expect(await key.sign(Uint8List.fromList([1, 2, 3])), hasLength(64));
  });

  test('persists registration without the development bearer token', () async {
    const store = AndroidRegistrationStore();
    expect(await store.load(), isNull);
    await store.save(
      Registration(
        installId: 'in_example',
        connectorUrl: Uri.parse('https://example.test/i/in_example/mcp'),
        tunnelUrl: Uri.parse('wss://example.test/t/in_example'),
        devToken: 'synthetic-development-token',
      ),
    );
    expect((await const AndroidRegistrationStore().load())!.installId, 'in_example');
    expect(jsonDecode(records['registration']!), isNot(contains('devToken')));
  });

  test('serializes concurrent grant writes and reads revocation from a new store', () async {
    var changes = 0;
    final store = AndroidGrantStore(onChanged: () => changes++);
    await Future.wait([store.put(grant('first')), const AndroidGrantStore().put(grant('second'))]);
    await store.revoke('first', DateTime.utc(2026, 11, 22));

    final restored = await const AndroidGrantStore().all();
    expect(restored.map((g) => g.grantId), ['first', 'second']);
    expect(restored.first.revokedAt, DateTime.utc(2026, 11, 22).toLocal());
    expect(restored.last.isActive, isTrue);
    expect(changes, 2);
  });

  test('failed persistence does not notify, discard existing data, or poison the next write', () async {
    var changes = 0;
    final store = AndroidGrantStore(onChanged: () => changes++);
    await store.put(grant('kept'));
    failNextWrite = true;
    await expectLater(store.revoke('kept', DateTime.utc(2026)), throwsA(isA<PlatformException>()));
    await store.put(grant('next'));

    expect((await store.active()).map((g) => g.grantId), ['kept', 'next']);
    expect(changes, 2);
  });

  test('biometrics require a native success and can be cancelled', () async {
    biometricResults.addAll([null, false, true]);
    expect(await authenticateWithAndroidBiometrics(), isFalse);
    expect(await authenticateWithAndroidBiometrics(), isFalse);
    expect(await authenticateWithAndroidBiometrics(), isTrue);
    await cancelAndroidBiometrics();
    expect(cancelled, isTrue);
  });
}
