import 'dart:convert';
import 'dart:io';

import 'package:echo_app/echo_catalog.dart';

/// Writes spec/fixtures/echo-catalog.json and .sha256 (the cross-language canonical-hash fixture).
Future<void> main(List<String> args) async {
  final dir = args.isEmpty ? '../../spec/fixtures' : args.first;
  final catalog = buildEchoCatalog();
  await File(
    '$dir/echo-catalog.json',
  ).writeAsString('${const JsonEncoder.withIndent('  ').convert(catalog.toJson())}\n');
  await File('$dir/echo-catalog.sha256').writeAsString('${catalog.hash}\n');
  stdout.writeln(catalog.hash);
}
