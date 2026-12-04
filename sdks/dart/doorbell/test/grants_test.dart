import 'dart:convert';
import 'dart:io';

import 'package:doorbell/doorbell.dart';
import 'package:test/test.dart';

DoorbellCatalog catalog() => DoorbellCatalog(
  app: const AppInfo(id: 'dev.doorbell.test', name: 'Test', version: '1.0.0'),
  scopes: const [Scope('t:read', 'Read', 'Read things')],
  tools: [
    ToolSpec(
      name: 'ping',
      description: 'pong',
      scope: 't:read',
      inputSchema: const {'type': 'object'},
      outputSchema: const {'type': 'object'},
      annotations: const ToolAnnotations.read(),
      handler: (_, _) async => {'ok': true},
    ),
  ],
);

StoredGrant grant(String id, {String client = 'https://claude.ai/client', List<String> scopes = const ['t:read']}) =>
    StoredGrant(
      grantId: id,
      clientId: client,
      clientName: 'Claude',
      scopes: scopes,
      createdAt: DateTime(2026),
      jws: 'x.y.z',
    );

Future<bool> allowed(DoorbellServer server, Map<String, Object?> grant) async {
  final out = await server.handleCall({
    'v': 1,
    't': 'call',
    'rid': 'r_test_000001',
    'deadline': DateTime.now().add(const Duration(seconds: 5)).millisecondsSinceEpoch,
    'grant': grant,
    'mcp': {
      'protocolVersion': '2026-07-28',
      'method': 'tools/call',
      'name': 'ping',
      'params': {'name': 'ping'},
    },
  });
  return out['outcome'] == 'result';
}

void main() {
  test('grantsHash matches the gateway (TypeScript) for the same ids', () {
    expect(
      grantsHash(['g_beta00002', 'g_alpha0001']),
      'sha256:d1d3bad2a5b5b9e94bc4b9d675c5853731366ae7d0d1bfbf39185a3414299aa8',
    );
    expect(grantsHash([]), 'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  });

  test('signGrant produces a compact JWS with the grant type header', () async {
    final key = P256SoftwareKey.generate();
    final jws = await signGrant(key, {
      'grantId': 'g_1',
      'scopes': ['t:read'],
    });
    final parts = jws.split('.');
    expect(parts, hasLength(3));
    final header = jsonDecode(utf8.decode(base64Url.decode(base64.normalize(parts[0]))));
    expect(header, {'alg': 'ES256', 'typ': 'doorbell-grant+jws'});
    expect(base64Url.decode(base64.normalize(parts[2])), hasLength(64));
  });

  group('DoorbellServer.withGrants', () {
    late MemoryGrantStore store;
    late DoorbellServer server;
    setUp(() async {
      store = MemoryGrantStore();
      await store.put(grant('g_held'));
      server = DoorbellServer.withGrants(catalog(), store);
    });

    test('accepts only held, active grants for the same client and approved scopes', () async {
      final ok = {
        'grantId': 'g_held',
        'clientId': 'https://claude.ai/client',
        'scopes': ['t:read'],
      };
      expect(await allowed(server, ok), isTrue);
      expect(await allowed(server, {...ok, 'grantId': 'g_unknown'}), isFalse);
      expect(await allowed(server, {...ok, 'clientId': 'https://evil.example/c'}), isFalse);
      expect(
        await allowed(server, {
          ...ok,
          'scopes': ['t:read', 't:admin'],
        }),
        isFalse,
      );
      await store.revoke('g_held', DateTime.now());
      expect(await allowed(server, ok), isFalse);
    });

    test('development grants only when allowed', () async {
      final dev = {
        'grantId': 'dev',
        'clientId': 'dev',
        'scopes': ['*'],
      };
      expect(await allowed(server, dev), isFalse);
      expect(await allowed(DoorbellServer.withGrants(catalog(), store, allowDevelopmentGrant: true), dev), isTrue);
    });
  });

  test('FileGrantStore round-trips and revokes', () async {
    final dir = await Directory.systemTemp.createTemp('doorbell-grants-');
    addTearDown(() => dir.delete(recursive: true));
    final store = FileGrantStore('${dir.path}/grants.json');
    await store.put(grant('g_one'));
    await store.put(grant('g_two', scopes: ['t:read']));
    expect((await store.active()).map((g) => g.grantId), ['g_one', 'g_two']);
    await store.revoke('g_one', DateTime(2026, 11, 19));
    final reloaded = FileGrantStore('${dir.path}/grants.json');
    expect((await reloaded.active()).map((g) => g.grantId), ['g_two']);
    expect((await reloaded.find('g_one'))!.revokedAt, DateTime(2026, 11, 19));
  });

  test('PairRequest parses the gateway frame', () {
    final r = PairRequest.fromFrame({
      'pairId': 'p_x',
      'code': 'TULIP-42',
      'client': {'clientId': 'dc_1', 'name': 'Agent', 'registration': 'dcr'},
      'scopes': ['t:read'],
      'expiresAt': 1763500000000,
    });
    expect(
      [r.code, r.clientName, r.registration, r.scopes],
      [
        'TULIP-42',
        'Agent',
        'dcr',
        ['t:read'],
      ],
    );
  });
}
