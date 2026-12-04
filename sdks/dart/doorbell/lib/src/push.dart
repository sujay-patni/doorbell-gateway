import 'dart:io';
import 'dart:math';

import 'keys.dart';
import 'registration.dart';

sealed class DoorbellPushTarget {
  const DoorbellPushTarget();

  Map<String, Object?> _toJson();
}

class FcmPushTarget extends DoorbellPushTarget {
  const FcmPushTarget(this.token);

  final String token;

  @override
  Map<String, Object?> _toJson() => {'provider': 'fcm', 'token': token};
}

class UnifiedPushTarget extends DoorbellPushTarget {
  const UnifiedPushTarget({required this.endpoint, required this.p256dh, required this.auth});

  final Uri endpoint;
  final String p256dh;
  final String auth;

  @override
  Map<String, Object?> _toJson() => {
    'provider': 'unifiedpush',
    'endpoint': endpoint.toString(),
    'p256dh': p256dh,
    'auth': auth,
  };
}

class PushEnrollmentException implements Exception {
  const PushEnrollmentException(this.status);

  final int status;

  @override
  String toString() => 'Doorbell push update failed: HTTP $status';
}

/// Sets or rotates this registration's wake target, or clears it when [target] is null.
///
/// The configured gateway must allow this app and provider. The wake target goes only to [gateway]
/// in a short-lived compact JWS. Use the key that registered the install and an HTTPS gateway.
/// Loopback development gateways may use HTTP.
Future<void> updatePushTarget({
  required Uri gateway,
  required Registration registration,
  required InstallKey key,
  required DoorbellPushTarget? target,
  HttpClient? client,
}) async {
  final loopback = const {'localhost', '127.0.0.1', '::1'}.contains(gateway.host);
  if ((!gateway.isScheme('https') && !(loopback && gateway.isScheme('http'))) ||
      gateway.host.isEmpty ||
      gateway.userInfo.isNotEmpty ||
      !RegExp(r'^in_[A-Za-z0-9_-]{22}$').hasMatch(registration.installId)) {
    throw ArgumentError('Expected a secure gateway and a valid Doorbell installation ID');
  }
  final random = Random.secure();
  final jws = await signInstallJws(key, 'doorbell-push+jws', {
    'aud': gateway.origin,
    'installId': registration.installId,
    'iat': DateTime.now().millisecondsSinceEpoch ~/ 1000,
    'jti': base64UrlNoPad(List.generate(16, (_) => random.nextInt(256))),
    'target': target?._toJson(),
  });
  final http = client ?? HttpClient();
  try {
    final request = await http.putUrl(gateway.resolve('/v1/installs/${registration.installId}/push'));
    request.followRedirects = false;
    request.headers.contentType = ContentType('application', 'jose');
    request.write(jws);
    final response = await request.close();
    await response.drain<void>();
    if (response.statusCode != HttpStatus.noContent) throw PushEnrollmentException(response.statusCode);
  } finally {
    if (client == null) http.close();
  }
}
