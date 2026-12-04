import 'dart:convert';

import 'package:doorbell/doorbell.dart';
import 'package:flutter/services.dart';

const _android = MethodChannel('dev.doorbell/android');

/// A non-exportable Android Keystore P-256 key for the current app install.
class AndroidInstallKey implements InstallKey {
  AndroidInstallKey._(this.publicJwk);

  /// Loads the install key, creating it for a new registration when [create] is true.
  /// Use `create: false` when resuming an existing registration.
  static Future<AndroidInstallKey> load({required bool create}) async {
    final jwk = await _android.invokeMapMethod<String, String>('loadInstallKey', {'create': create});
    if (jwk == null || jwk['kty'] != 'EC' || jwk['crv'] != 'P-256' || !jwk.containsKey('x') || !jwk.containsKey('y')) {
      throw StateError('Android did not return a P-256 install key.');
    }
    return AndroidInstallKey._(Map.unmodifiable(jwk));
  }

  @override
  String get alg => 'ES256';

  @override
  final Map<String, String> publicJwk;

  @override
  Future<Uint8List> sign(Uint8List message) async {
    final signature = await _android.invokeMethod<Uint8List>('sign', {'message': message});
    if (signature == null || signature.length != 64) {
      throw StateError('Android did not return a 64-byte ES256 signature.');
    }
    return signature;
  }
}

/// Persists the gateway registration in app-private, backup-excluded encrypted storage.
class AndroidRegistrationStore {
  const AndroidRegistrationStore();

  Future<Registration?> load() async {
    final data = await _read('registration');
    if (data == null) return null;
    return Registration.fromJson(jsonDecode(data) as Map<String, Object?>);
  }

  Future<void> save(Registration registration) => _write(
    'registration',
    jsonEncode({
      'installId': registration.installId,
      'connectorUrl': registration.connectorUrl.toString(),
      'tunnelUrl': registration.tunnelUrl.toString(),
    }),
  );
}

/// An encrypted, backup-excluded grant store. Updates are serialized per Dart isolate.
class AndroidGrantStore implements GrantStore {
  const AndroidGrantStore({this.onChanged});

  final VoidCallback? onChanged;
  static Future<void> _pending = Future.value();

  @override
  Future<List<StoredGrant>> all() => _serialize(_readGrants);

  @override
  Future<void> put(StoredGrant grant) =>
      _update((current) => [...current.where((stored) => stored.grantId != grant.grantId), grant]);

  @override
  Future<void> revoke(String grantId, DateTime at) => _update(
    (current) => [
      for (final grant in current)
        if (grant.grantId == grantId && grant.isActive) grant.revoked(at) else grant,
    ],
  );

  Future<void> _update(List<StoredGrant> Function(List<StoredGrant>) change) async {
    await _serialize(() async {
      final updated = change(await _readGrants());
      await _write('grants', jsonEncode([for (final grant in updated) grant.toJson()]));
    });
    onChanged?.call();
  }

  static Future<T> _serialize<T>(Future<T> Function() operation) {
    final next = _pending.then((_) => operation());
    _pending = next.then<void>((_) {}, onError: (Object _, StackTrace _) {});
    return next;
  }
}

/// Opens a strong-biometric-only Android prompt on a FlutterFragmentActivity.
Future<bool> authenticateWithAndroidBiometrics() async => await _android.invokeMethod<bool>('authenticate') ?? false;

/// Dismisses an outstanding biometric prompt when its pairing request ends.
Future<void> cancelAndroidBiometrics() => _android.invokeMethod<void>('cancelAuthentication');

Future<String?> _read(String slot) => _android.invokeMethod<String>('read', {'slot': slot});

Future<void> _write(String slot, String value) => _android.invokeMethod<void>('write', {'slot': slot, 'value': value});

Future<List<StoredGrant>> _readGrants() async {
  final data = await _read('grants');
  if (data == null) return [];
  return [for (final grant in jsonDecode(data) as List<Object?>) StoredGrant.fromJson(grant as Map<String, Object?>)];
}
