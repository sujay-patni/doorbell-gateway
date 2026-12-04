import 'dart:convert';

/// RFC 8785 JSON Canonicalization Scheme for JSON-compatible Dart values.
///
/// Keys are sorted by UTF-16 code units. Integers print as integers; doubles use the shortest
/// round-trip form, which matches ECMAScript for the values catalogs contain.
String canonicalJson(Object? value) {
  if (value == null || value is bool || value is String) return jsonEncode(value);
  if (value is int) return value.toString();
  if (value is double) {
    if (!value.isFinite) throw ArgumentError('Non-finite number');
    if (value == value.truncateToDouble() && value.abs() < 1e21) return value.toInt().toString();
    return jsonEncode(value);
  }
  if (value is List) return '[${value.map(canonicalJson).join(',')}]';
  if (value is Map) {
    final keys = value.keys.cast<String>().where((k) => value[k] != null || value.containsKey(k)).toList()
      ..sort(_compareUtf16);
    return '{${keys.map((k) => '${jsonEncode(k)}:${canonicalJson(value[k])}').join(',')}}';
  }
  throw ArgumentError('Unsupported JSON value: ${value.runtimeType}');
}

int _compareUtf16(String a, String b) {
  final n = a.length < b.length ? a.length : b.length;
  for (var i = 0; i < n; i++) {
    final d = a.codeUnitAt(i) - b.codeUnitAt(i);
    if (d != 0) return d;
  }
  return a.length - b.length;
}
