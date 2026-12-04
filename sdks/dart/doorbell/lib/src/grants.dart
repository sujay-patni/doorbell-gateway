import 'dart:convert';
import 'dart:io';
import 'dart:math';

import 'package:crypto/crypto.dart';

import 'keys.dart';

/// A connection the user approved on this device. The device is the authority: the gateway can only use
/// grants that are listed here.
class StoredGrant {
  const StoredGrant({
    required this.grantId,
    required this.clientId,
    required this.clientName,
    required this.scopes,
    required this.createdAt,
    required this.jws,
    this.revokedAt,
  });

  factory StoredGrant.fromJson(Map<String, Object?> j) => StoredGrant(
    grantId: j['grantId']! as String,
    clientId: j['clientId']! as String,
    clientName: j['clientName']! as String,
    scopes: [for (final s in j['scopes']! as List<Object?>) s! as String],
    createdAt: DateTime.fromMillisecondsSinceEpoch(j['createdAt']! as int),
    jws: j['jws']! as String,
    revokedAt: j['revokedAt'] == null ? null : DateTime.fromMillisecondsSinceEpoch(j['revokedAt']! as int),
  );

  final String grantId;
  final String clientId;
  final String clientName;
  final List<String> scopes;
  final DateTime createdAt;
  final String jws;
  final DateTime? revokedAt;

  bool get isActive => revokedAt == null;

  StoredGrant revoked(DateTime at) => StoredGrant(
    grantId: grantId,
    clientId: clientId,
    clientName: clientName,
    scopes: scopes,
    createdAt: createdAt,
    jws: jws,
    revokedAt: at,
  );

  Map<String, Object?> toJson() => {
    'grantId': grantId,
    'clientId': clientId,
    'clientName': clientName,
    'scopes': scopes,
    'createdAt': createdAt.millisecondsSinceEpoch,
    'jws': jws,
    if (revokedAt != null) 'revokedAt': revokedAt!.millisecondsSinceEpoch,
  };
}

/// Where the app keeps its grants. Phone apps should use encrypted, device-only storage.
abstract interface class GrantStore {
  Future<List<StoredGrant>> all();
  Future<void> put(StoredGrant grant);
  Future<void> revoke(String grantId, DateTime at);
}

extension GrantStoreQueries on GrantStore {
  Future<List<StoredGrant>> active() async => [
    for (final g in await all())
      if (g.isActive) g,
  ];

  Future<StoredGrant?> find(String grantId) async {
    for (final g in await all()) {
      if (g.grantId == grantId) return g;
    }
    return null;
  }
}

class MemoryGrantStore implements GrantStore {
  final Map<String, StoredGrant> _grants = {};

  @override
  Future<List<StoredGrant>> all() async => _grants.values.toList();

  @override
  Future<void> put(StoredGrant grant) async => _grants[grant.grantId] = grant;

  @override
  Future<void> revoke(String grantId, DateTime at) async {
    final g = _grants[grantId];
    if (g != null && g.isActive) _grants[grantId] = g.revoked(at);
  }
}

/// A JSON file, for development apps and CLIs only (not encrypted).
class FileGrantStore implements GrantStore {
  FileGrantStore(this.path);
  final String path;

  @override
  Future<List<StoredGrant>> all() async {
    final f = File(path);
    if (!f.existsSync()) return [];
    final list = jsonDecode(await f.readAsString()) as List<Object?>;
    return [for (final j in list) StoredGrant.fromJson(j! as Map<String, Object?>)];
  }

  @override
  Future<void> put(StoredGrant grant) async =>
      _write([...(await all()).where((g) => g.grantId != grant.grantId), grant]);

  @override
  Future<void> revoke(String grantId, DateTime at) async =>
      _write([for (final g in await all()) g.grantId == grantId && g.isActive ? g.revoked(at) : g]);

  Future<void> _write(List<StoredGrant> grants) async {
    final f = File(path);
    await f.parent.create(recursive: true);
    await f.writeAsString(jsonEncode([for (final g in grants) g.toJson()]));
  }
}

/// A gateway asking the user to approve a new agent connection.
class PairRequest {
  const PairRequest({
    required this.pairId,
    required this.code,
    required this.clientId,
    required this.clientName,
    required this.registration,
    required this.scopes,
    required this.expiresAt,
    this.clientUri,
  });

  factory PairRequest.fromFrame(Map<String, Object?> f) {
    final client = f['client']! as Map<String, Object?>;
    return PairRequest(
      pairId: f['pairId']! as String,
      code: f['code']! as String,
      clientId: client['clientId']! as String,
      clientName: client['name']! as String,
      clientUri: client['uri'] as String?,
      registration: client['registration'] as String? ?? 'dcr',
      scopes: [for (final s in f['scopes']! as List<Object?>) s! as String],
      expiresAt: DateTime.fromMillisecondsSinceEpoch(f['expiresAt']! as int),
    );
  }

  final String pairId;

  /// Show this to the user; the browser shows the same code. Different codes mean: reject.
  final String code;
  final String clientId;
  final String clientName;
  final String? clientUri;

  /// `cimd` (the client's identity is a URL it controls) or `dcr` (self-registered, name unverified).
  final String registration;
  final List<String> scopes;
  final DateTime expiresAt;
}

class PairDecision {
  const PairDecision.approve(this.scopes) : approved = true;
  const PairDecision.reject() : approved = false, scopes = const [];

  final bool approved;

  /// The scopes the user allowed; must be a subset of the requested ones.
  final List<String> scopes;
}

typedef PairHandler = Future<PairDecision> Function(PairRequest request);

const grantJwsType = 'doorbell-grant+jws';

/// Signs a grant as a compact JWS with the install key.
Future<String> signGrant(InstallKey key, Map<String, Object?> payload) => signInstallJws(key, grantJwsType, payload);

/// `sha256:<hex>` of the sorted active grant ids joined by newlines (tunnel/1 §4.3).
String grantsHash(Iterable<String> activeIds) {
  final ids = activeIds.toList()..sort();
  return 'sha256:${sha256.convert(utf8.encode(ids.join('\n')))}';
}

String newGrantId() {
  final r = Random.secure();
  return 'g_${base64UrlNoPad(List.generate(16, (_) => r.nextInt(256)))}';
}
