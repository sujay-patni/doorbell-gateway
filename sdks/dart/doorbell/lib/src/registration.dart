import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'keys.dart';

class Registration {
  const Registration({required this.installId, required this.connectorUrl, required this.tunnelUrl, this.devToken});

  factory Registration.fromJson(Map<String, Object?> json) => Registration(
    installId: json['installId'] as String,
    connectorUrl: Uri.parse(json['connectorUrl'] as String),
    tunnelUrl: Uri.parse(json['tunnelUrl'] as String),
    devToken: json['devToken'] as String?,
  );

  final String installId;

  /// The URL the user pastes into Claude, ChatGPT or another MCP client.
  final Uri connectorUrl;
  final Uri tunnelUrl;

  /// Only from development gateways (M1). Treat as a password.
  final String? devToken;

  Map<String, Object?> toJson() => {
    'installId': installId,
    'connectorUrl': connectorUrl.toString(),
    'tunnelUrl': tunnelUrl.toString(),
    'devToken': ?devToken,
  };
}

class RegistrationException implements Exception {
  const RegistrationException(this.status, this.code);
  final int status;
  final String code;

  @override
  String toString() => 'Registration failed: HTTP $status $code';
}

/// Registers this install with a gateway. Do this once per install, and again if the gateway forgets the
/// install (see [DoorbellTunnel.onUnknownInstall]).
///
/// The gateway first hands out a single-use challenge; the app signs it with [key] so the gateway knows the
/// app holds the private key it is registering (proof of possession). Gateways in `invite` mode also need
/// an [invite] from their operator; gateways in `open` mode ignore it.
Future<Registration> registerInstall({
  required Uri gateway,
  String? invite,
  required String appId,
  required InstallKey key,
  HttpClient? client,
}) async {
  final http = client ?? HttpClient();
  try {
    final challenge = await _post(http, gateway.resolve('/v1/installs/challenge'), const {});
    final nonce = challenge['challenge'];
    if (nonce is! String) throw const RegistrationException(201, 'invalid_challenge');
    final message = registrationMessage(
      issuer: issuerOf(gateway),
      challenge: nonce,
      appId: appId,
      alg: key.alg,
      publicJwk: key.publicJwk,
    );
    final sig = await key.sign(Uint8List.fromList(utf8.encode(message)));
    final body = await _post(http, gateway.resolve('/v1/installs'), {
      'invite': ?invite,
      'appId': appId,
      'alg': key.alg,
      'publicKeyJwk': key.publicJwk,
      'challenge': nonce,
      'sig': base64UrlNoPad(sig),
    });
    return Registration.fromJson(body);
  } finally {
    if (client == null) http.close();
  }
}

/// What the install key signs to register (must match the gateway's `registrationMessage`).
String registrationMessage({
  required String issuer,
  required String challenge,
  required String appId,
  required String alg,
  required Map<String, String> publicJwk,
}) => ['doorbell-register-v1', issuer, challenge, appId, alg, publicJwk['x'] ?? '', publicJwk['y'] ?? ''].join('\n');

/// The gateway's issuer (origin) for an HTTP(S) or WS(S) URL: scheme, host and non-default port.
String issuerOf(Uri url) {
  final scheme = switch (url.scheme) {
    'wss' || 'https' => 'https',
    _ => 'http',
  };
  final defaultPort = scheme == 'https' ? 443 : 80;
  final port = url.hasPort && url.port != defaultPort ? ':${url.port}' : '';
  return '$scheme://${url.host}$port';
}

Future<Map<String, Object?>> _post(HttpClient http, Uri url, Map<String, Object?> json) async {
  final request = await http.postUrl(url);
  request.headers.contentType = ContentType.json;
  request.write(jsonEncode(json));
  final response = await request.close();
  final body = await response.transform(utf8.decoder).join();
  Map<String, Object?>? decoded;
  try {
    decoded = jsonDecode(body) as Map<String, Object?>;
  } catch (_) {}
  if (response.statusCode != 201 || decoded == null) {
    throw RegistrationException(response.statusCode, decoded?['error'] as String? ?? 'unknown');
  }
  return decoded;
}
