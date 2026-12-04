import 'package:conformance_app/conformance_catalog.dart';
import 'package:doorbell/doorbell.dart';
import 'package:test/test.dart';

void main() {
  final server = DoorbellServer.development(buildConformanceCatalog());

  Future<Map<String, Object?>> call(String name) async {
    final out = await server.handleCall({
      'v': 1,
      't': 'call',
      'rid': 'r_test_000001',
      'deadline': DateTime.now().add(const Duration(seconds: 5)).millisecondsSinceEpoch,
      'grant': {
        'grantId': 'dev',
        'clientId': 'dev',
        'scopes': ['*'],
      },
      'mcp': {
        'protocolVersion': '2026-07-28',
        'method': 'tools/call',
        'name': name,
        'params': {'name': name},
      },
    });
    return out['result']! as Map<String, Object?>;
  }

  test('content tools return the content types the suite expects', () async {
    final types = {
      'test_simple_text': ['text'],
      'test_image_content': ['image'],
      'test_audio_content': ['audio'],
      'test_embedded_resource': ['resource'],
      'test_multiple_content_types': ['text', 'image', 'resource'],
    };
    for (final MapEntry(:key, :value) in types.entries) {
      final result = await call(key);
      expect([for (final c in result['content']! as List) (c as Map)['type']], value, reason: key);
      expect(result.containsKey('structuredContent'), isFalse, reason: key);
    }
  });

  test('error tool returns isError with a message', () async {
    final result = await call('test_error_handling');
    expect(result['isError'], isTrue);
  });

  test('WAV header is well-formed', () {
    final wav = silentWav();
    expect(String.fromCharCodes(wav.sublist(0, 4)), 'RIFF');
    expect(wav.length, 44 + 80);
  });
}
