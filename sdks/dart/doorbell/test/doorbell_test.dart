import 'dart:convert';
import 'dart:typed_data';

import 'package:doorbell/doorbell.dart';
import 'package:pointycastle/export.dart';
import 'package:test/test.dart';

DoorbellCatalog catalog() => DoorbellCatalog(
  app: const AppInfo(id: 'dev.doorbell.test', name: 'Test', version: '1.0.0'),
  scopes: const [
    Scope('t:read', 'Read', 'Read things'),
    Scope('t:write', 'Write', 'Write things', implies: ['t:read']),
  ],
  tools: [
    ToolSpec(
      name: 'add',
      description: 'a + b',
      scope: 't:read',
      inputSchema: const {
        'type': 'object',
        'properties': {
          'a': {'type': 'integer'},
          'b': {'type': 'integer', 'maximum': 10},
        },
        'required': ['a', 'b'],
        'additionalProperties': false,
      },
      outputSchema: const {'type': 'object'},
      annotations: const ToolAnnotations.read(),
      handler: (args, ctx) async => {'sum': (args['a'] as int) + (args['b'] as int), 'grant': ctx.grant.grantId},
    ),
    ToolSpec(
      name: 'refuse',
      description: 'refuses',
      scope: 't:read',
      inputSchema: const {'type': 'object'},
      outputSchema: const {'type': 'object'},
      annotations: const ToolAnnotations.read(),
      handler: (_, _) async => throw const ToolRefusal('Not today'),
    ),
    ToolSpec(
      name: 'crash',
      description: 'crashes',
      scope: 't:read',
      inputSchema: const {'type': 'object'},
      outputSchema: const {'type': 'object'},
      annotations: const ToolAnnotations.read(),
      handler: (_, _) async => throw StateError('secret 4242'),
    ),
    ToolSpec(
      name: 'write',
      description: 'writes',
      scope: 't:write',
      inputSchema: const {'type': 'object'},
      outputSchema: const {'type': 'object'},
      annotations: const ToolAnnotations(readOnly: false),
      handler: (_, _) async => {'ok': true},
    ),
  ],
  resourceTemplates: [
    ResourceTemplateSpec(
      uriTemplate: 't://item/{id}',
      name: 'item',
      scope: 't:read',
      handler: (uri, _) async => ResourceContents.json({'uri': uri}),
    ),
  ],
);

Map<String, Object?> callFrame(
  String name, {
  Map<String, Object?> args = const {},
  List<String> scopes = const ['t:read'],
  String grantId = 'g1',
  String method = 'tools/call',
  String? headerName,
}) => {
  'v': 1,
  't': 'call',
  'rid': 'r_test_000001',
  'deadline': DateTime.now().add(const Duration(seconds: 5)).millisecondsSinceEpoch,
  'grant': {'grantId': grantId, 'clientId': 'c', 'scopes': scopes},
  'mcp': {
    'protocolVersion': '2026-07-28',
    'method': method,
    'name': headerName ?? name,
    'params': method == 'tools/call' ? {'name': name, 'arguments': args} : {'uri': name},
  },
};

void main() {
  group('canonicalJson', () {
    test('sorts keys by UTF-16 and prints integral doubles as integers', () {
      expect(
        canonicalJson({
          'b': 1,
          'a': [true, null, 'x'],
          '€': 0,
          '\u0080': 1.0,
        }),
        '{"a":[true,null,"x"],"b":1,"\u0080":1,"€":0}',
      );
    });
  });

  group('validateJson', () {
    const schema = {
      'type': 'object',
      'properties': {
        'n': {'type': 'integer', 'minimum': 1, 'maximum': 5},
        'd': {'type': 'string', 'format': 'date'},
        'e': {
          'enum': ['x', 'y'],
        },
        'l': {
          'type': 'array',
          'items': {'type': 'string'},
          'maxItems': 2,
        },
      },
      'required': ['n'],
      'additionalProperties': false,
    };
    test('accepts valid values', () {
      expect(
        validateJson({
          'n': 3,
          'd': '2026-02-28',
          'e': 'x',
          'l': ['a'],
        }, schema),
        isEmpty,
      );
    });
    test('reports each problem with a path', () {
      final errors = validateJson({
        'n': 9,
        'd': '2026-02-30',
        'e': 'z',
        'l': ['a', 'b', 1],
        'extra': 1,
      }, schema);
      expect(errors, hasLength(6));
      expect(
        errors.join(' '),
        allOf(contains('/n'), contains('/d'), contains('/e'), contains('/l'), contains('/extra')),
      );
      expect(validateJson(<String, Object?>{}, schema), ['/n: is required']);
    });
  });

  group('P256SoftwareKey', () {
    test('signs in r||s form that verifies, and survives a JWK round trip', () async {
      final key = P256SoftwareKey.generate();
      final restored = P256SoftwareKey.fromPrivateJwk(key.toPrivateJwk());
      expect(restored.publicJwk, key.publicJwk);
      final message = Uint8List.fromList(utf8.encode('doorbell-tunnel-v1\nhello'));
      final sig = await restored.sign(message);
      expect(sig, hasLength(64));
      final jwk = key.publicJwk;
      BigInt n(String s) =>
          base64Url.decode(base64.normalize(s)).fold(BigInt.zero, (a, b) => (a << 8) | BigInt.from(b));
      final curve = ECCurve_secp256r1();
      final pub = ECPublicKey(curve.curve.createPoint(n(jwk['x']!), n(jwk['y']!)), curve);
      final verifier = ECDSASigner(SHA256Digest())..init(false, PublicKeyParameter<ECPublicKey>(pub));
      final r = sig.sublist(0, 32).fold(BigInt.zero, (a, b) => (a << 8) | BigInt.from(b));
      final s = sig.sublist(32).fold(BigInt.zero, (a, b) => (a << 8) | BigInt.from(b));
      expect(verifier.verifySignature(message, ECSignature(r, s)), isTrue);
    });
  });

  group('DoorbellServer', () {
    late List<AuditEvent> audit;
    late DoorbellServer server;
    setUp(() {
      audit = [];
      server = DoorbellServer(catalog: catalog(), checkGrant: (g) => g.grantId != 'revoked', onAudit: audit.add);
    });

    test('runs a tool and returns structured and text content', () async {
      final out = await server.handleCall(callFrame('add', args: {'a': 2, 'b': 3}));
      expect(out['outcome'], 'result');
      final result = out['result']! as Map<String, Object?>;
      expect(result['structuredContent'], {'sum': 5, 'grant': 'g1'});
      expect(jsonDecode(((result['content']! as List).single as Map)['text'] as String), {'sum': 5, 'grant': 'g1'});
      expect(audit.single.outcome, 'ok');
    });

    test('refuses revoked grants and out-of-scope tools before running them', () async {
      expect(
        (await server.handleCall(callFrame('add', args: {'a': 1, 'b': 1}, grantId: 'revoked')))['outcome'],
        'error',
      );
      expect((await server.handleCall(callFrame('write')))['outcome'], 'error');
      expect((await server.handleCall(callFrame('write', scopes: ['t:write'])))['outcome'], 'result');
      expect(audit.map((e) => e.outcome), ['denied', 'denied', 'ok']);
    });

    test('refuses when the forwarded name differs from params.name', () async {
      final out = await server.handleCall(callFrame('add', args: {'a': 1, 'b': 1}, headerName: 'write'));
      expect(out['outcome'], 'error');
    });

    test('invalid arguments become a tool error and never reach the handler', () async {
      final out = await server.handleCall(callFrame('add', args: {'a': 1, 'b': 11}));
      final result = out['result']! as Map<String, Object?>;
      expect(result['isError'], isTrue);
      expect(audit.single.outcome, 'invalid');
    });

    test('ToolRefusal text reaches the agent; other errors stay on the device', () async {
      final refused = (await server.handleCall(callFrame('refuse')))['result']! as Map<String, Object?>;
      expect(jsonEncode(refused), contains('Not today'));
      final crashed = (await server.handleCall(callFrame('crash')))['result']! as Map<String, Object?>;
      expect(crashed['isError'], isTrue);
      expect(jsonEncode(crashed), isNot(contains('4242')));
    });

    test('reads resource templates', () async {
      final out = await server.handleCall(callFrame('t://item/7', method: 'resources/read'));
      final contents = ((out['result']! as Map)['contents'] as List).single as Map;
      expect(jsonDecode(contents['text'] as String), {'uri': 't://item/7'});
      expect((await server.handleCall(callFrame('t://other/7', method: 'resources/read')))['outcome'], 'error');
    });

    test('audit events never contain arguments', () async {
      await server.handleCall(callFrame('add', args: {'a': 4242, 'b': 1}));
      final e = audit.single;
      expect([e.requestId, e.grantId, e.clientId, e.method, e.name, e.outcome].join(), isNot(contains('4242')));
    });
  });

  group('DoorbellCatalog', () {
    test('expands implied scopes and * for development grants', () {
      final c = catalog();
      expect(c.expand(['t:write']), {'t:write', 't:read'});
      expect(c.expand(['*']), {'t:read', 't:write'});
    });

    test('rejects duplicate tool names', () {
      final c = catalog();
      expect(
        () => DoorbellCatalog(app: c.app, scopes: c.scopes, tools: [c.tools.first, c.tools.first]),
        throwsArgumentError,
      );
    });
  });
}
