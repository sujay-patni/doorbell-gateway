/// Validates JSON values against the subset of JSON Schema 2020-12 that tool input schemas use:
/// `type`, `properties`, `required`, `additionalProperties`, `items`, `enum`, `const`, `minimum`,
/// `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `minLength`, `maxLength`, `pattern`, `minItems`,
/// `maxItems` and `format: date`. Other keywords are ignored (the handler stays responsible for them).
List<String> validateJson(Object? value, Map<String, Object?> schema, [String path = '']) {
  final errors = <String>[];
  final at = path.isEmpty ? '/' : path;

  final type = schema['type'];
  if (type != null) {
    final types = type is List ? type.cast<String>() : [type as String];
    if (!types.any((t) => _isType(value, t))) {
      errors.add('$at: expected ${types.join(' or ')}');
      return errors;
    }
  }
  if (schema.containsKey('const') && !_deepEquals(value, schema['const'])) {
    errors.add('$at: must be ${schema['const']}');
  }
  final enumValues = schema['enum'];
  if (enumValues is List && !enumValues.any((e) => _deepEquals(e, value))) {
    errors.add('$at: must be one of ${enumValues.join(', ')}');
  }

  if (value is num) {
    num? n(String k) => schema[k] is num ? schema[k] as num : null;
    if (n('minimum') != null && value < n('minimum')!) errors.add('$at: must be ≥ ${n('minimum')}');
    if (n('maximum') != null && value > n('maximum')!) errors.add('$at: must be ≤ ${n('maximum')}');
    if (n('exclusiveMinimum') != null && value <= n('exclusiveMinimum')!) {
      errors.add('$at: must be > ${n('exclusiveMinimum')}');
    }
    if (n('exclusiveMaximum') != null && value >= n('exclusiveMaximum')!) {
      errors.add('$at: must be < ${n('exclusiveMaximum')}');
    }
  }

  if (value is String) {
    final length = value.runes.length;
    if (schema['minLength'] is int && length < (schema['minLength'] as int)) errors.add('$at: too short');
    if (schema['maxLength'] is int && length > (schema['maxLength'] as int)) errors.add('$at: too long');
    if (schema['pattern'] is String && !RegExp(schema['pattern'] as String, unicode: true).hasMatch(value)) {
      errors.add('$at: does not match the pattern');
    }
    if (schema['format'] == 'date' && !_isDate(value)) errors.add('$at: must be a date (YYYY-MM-DD)');
  }

  if (value is List) {
    if (schema['minItems'] is int && value.length < (schema['minItems'] as int)) errors.add('$at: too few items');
    if (schema['maxItems'] is int && value.length > (schema['maxItems'] as int)) errors.add('$at: too many items');
    final items = schema['items'];
    if (items is Map<String, Object?>) {
      for (var i = 0; i < value.length; i++) {
        errors.addAll(validateJson(value[i], items, '$path/$i'));
      }
    }
  }

  if (value is Map) {
    final props = schema['properties'] is Map<String, Object?>
        ? schema['properties'] as Map<String, Object?>
        : const <String, Object?>{};
    final required = schema['required'] is List ? (schema['required'] as List).cast<String>() : const <String>[];
    for (final key in required) {
      if (!value.containsKey(key)) errors.add('$path/$key: is required');
    }
    final additional = schema['additionalProperties'];
    for (final entry in value.entries) {
      final key = entry.key as String;
      final sub = props[key];
      if (sub is Map<String, Object?>) {
        errors.addAll(validateJson(entry.value, sub, '$path/$key'));
      } else if (additional == false) {
        errors.add('$path/$key: is not allowed');
      } else if (additional is Map<String, Object?>) {
        errors.addAll(validateJson(entry.value, additional, '$path/$key'));
      }
    }
  }
  return errors;
}

bool _isType(Object? v, String t) => switch (t) {
  'object' => v is Map,
  'array' => v is List,
  'string' => v is String,
  'integer' => v is int || (v is double && v == v.truncateToDouble() && v.isFinite),
  'number' => v is num,
  'boolean' => v is bool,
  'null' => v == null,
  _ => true,
};

bool _isDate(String s) {
  final m = RegExp(r'^(\d{4})-(\d{2})-(\d{2})$').firstMatch(s);
  if (m == null) return false;
  final y = int.parse(m[1]!), mo = int.parse(m[2]!), d = int.parse(m[3]!);
  final date = DateTime.utc(y, mo, d);
  return date.year == y && date.month == mo && date.day == d;
}

bool _deepEquals(Object? a, Object? b) {
  if (a is List && b is List) {
    if (a.length != b.length) return false;
    for (var i = 0; i < a.length; i++) {
      if (!_deepEquals(a[i], b[i])) return false;
    }
    return true;
  }
  if (a is Map && b is Map) {
    if (a.length != b.length) return false;
    return a.keys.every((k) => b.containsKey(k) && _deepEquals(a[k], b[k]));
  }
  return a == b;
}
