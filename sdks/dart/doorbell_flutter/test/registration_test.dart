import 'dart:convert';
import 'dart:io';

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

  setUp(() {
    records.clear();
    keyRequests.clear();
    messenger.setMockMethodCallHandler(channel, (call) async {
      final args = call.arguments as Map<Object?, Object?>?;
      switch (call.method) {
        case 'loadInstallKey':
          keyRequests.add(args!['create'] as bool);
          return {'kty': 'EC', 'crv': 'P-256', 'x': 'public-x', 'y': 'public-y'};
        case 'read':
          return records[args!['slot'] as String];
        case 'write':
          records[args!['slot'] as String] = args['value'] as String;
          return null;
        default:
          throw MissingPluginException(call.method);
      }
    });
  });
  tearDown(() => messenger.setMockMethodCallHandler(channel, null));

  Registration registrationOn(String origin, String id) => Registration(
    installId: id,
    connectorUrl: Uri.parse('$origin/i/$id/mcp'),
    tunnelUrl: Uri.parse('${origin.replaceFirst('http', 'ws')}/t/$id'),
  );

  /// A fake `registerInstall` recording what it was asked.
  InstallRegistrar registrar(List<String?> invites, Future<Registration> Function(Uri gateway) answer) =>
      ({required Uri gateway, String? invite, required String appId, required InstallKey key, HttpClient? client}) {
        invites.add(invite);
        expect(appId, 'dev.doorbell.example.notes');
        expect(key.publicJwk['x'], 'public-x');
        return answer(gateway);
      };

  test('an open gateway registers without an invite and the registration is saved', () async {
    final invites = <String?>[];
    final reg = await registerAndroidInstall(
      gateway: Uri.parse('https://gw.example'),
      appId: 'dev.doorbell.example.notes',
      register: registrar(invites, (_) async => registrationOn('https://gw.example', 'in_1')),
    );
    expect(invites, [null]);
    expect(keyRequests, [true]);
    expect(reg.installId, 'in_1');
    expect((jsonDecode(records['registration']!) as Map<String, Object?>)['installId'], 'in_1');
    expect((await const AndroidRegistrationStore().load())?.connectorUrl, reg.connectorUrl);
  });

  test('an invite-only gateway asks for an invite, then accepts one', () async {
    final invites = <String?>[];
    final refused = registrar(invites, (_) async => throw const RegistrationException(403, 'invite_required'));
    await expectLater(
      registerAndroidInstall(
        gateway: Uri.parse('https://gw.example'),
        appId: 'dev.doorbell.example.notes',
        register: refused,
      ),
      throwsA(isA<InviteRequired>().having((e) => e.invalid, 'invalid', isFalse)),
    );
    final badInvite = registrar(invites, (_) async => throw const RegistrationException(403, 'invalid_invite'));
    await expectLater(
      registerAndroidInstall(
        gateway: Uri.parse('https://gw.example'),
        appId: 'dev.doorbell.example.notes',
        invite: ' inv_used ',
        register: badInvite,
      ),
      throwsA(isA<InviteRequired>().having((e) => e.invalid, 'invalid', isTrue)),
    );
    expect(invites, [null, 'inv_used']);
    expect(records, isEmpty);
  });

  test('refuses a registration that points at another gateway', () async {
    await expectLater(
      registerAndroidInstall(
        gateway: Uri.parse('https://gw.example'),
        appId: 'dev.doorbell.example.notes',
        register: registrar([], (_) async => registrationOn('https://evil.example', 'in_1')),
      ),
      throwsStateError,
    );
    expect(records, isEmpty);
  });

  test('re-registration reuses the existing key on the same gateway and saves the new install', () async {
    final gateways = <Uri>[];
    final next = await reregisterAndroidInstall(
      previous: registrationOn('https://gw.example:8443', 'in_old'),
      appId: 'dev.doorbell.example.notes',
      register: registrar([], (gateway) async {
        gateways.add(gateway);
        return registrationOn('https://gw.example:8443', 'in_new');
      }),
    );
    expect(gateways.single.toString(), 'https://gw.example:8443');
    expect(keyRequests, [false]);
    expect(next?.installId, 'in_new');
    expect((jsonDecode(records['registration']!) as Map<String, Object?>)['installId'], 'in_new');
  });

  test('re-registration gives up (null) on an invite-only gateway and rethrows other failures', () async {
    final previous = registrationOn('https://gw.example', 'in_old');
    expect(
      await reregisterAndroidInstall(
        previous: previous,
        appId: 'dev.doorbell.example.notes',
        register: registrar([], (_) async => throw const RegistrationException(403, 'invite_required')),
      ),
      isNull,
    );
    await expectLater(
      reregisterAndroidInstall(
        previous: previous,
        appId: 'dev.doorbell.example.notes',
        register: registrar([], (_) async => throw const RegistrationException(429, 'rate_limited')),
      ),
      throwsA(isA<RegistrationException>()),
    );
    expect(records, isEmpty);
  });
}
