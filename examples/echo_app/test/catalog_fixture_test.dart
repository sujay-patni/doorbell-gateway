import 'dart:convert';
import 'dart:io';

import 'package:echo_app/echo_catalog.dart';
import 'package:test/test.dart';

/// The gateway's TypeScript tests hash the same fixture; both must agree (cross-language RFC 8785).
void main() {
  test('echo catalog matches the committed fixture and hash', () {
    final catalog = buildEchoCatalog();
    final fixture = jsonDecode(File('../../spec/fixtures/echo-catalog.json').readAsStringSync());
    expect(catalog.toJson(), fixture, reason: 'Run `dart run echo_app:fixture` after changing the catalog.');
    expect(catalog.hash, File('../../spec/fixtures/echo-catalog.sha256').readAsStringSync().trim());
  });
}
