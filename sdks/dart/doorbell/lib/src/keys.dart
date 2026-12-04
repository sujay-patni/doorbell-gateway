import 'dart:convert';
import 'dart:math';
import 'dart:typed_data';

import 'package:pointycastle/export.dart';

/// The install's signing key. On phones, implement this with the platform keystore (hardware-backed,
/// non-exportable); [P256SoftwareKey] is for tests, CLIs and development.
abstract interface class InstallKey {
  /// `ES256` (ECDSA P-256 / SHA-256) or `EdDSA` (Ed25519).
  String get alg;

  /// Public key as a JWK (no private parts).
  Map<String, String> get publicJwk;

  /// Signs [message]. For ES256 returns the 64-byte `r‖s` form.
  Future<Uint8List> sign(Uint8List message);
}

/// An ES256 key held in memory.
class P256SoftwareKey implements InstallKey {
  P256SoftwareKey._(this._private, this._public);

  factory P256SoftwareKey.generate() {
    final random = FortunaRandom()
      ..seed(KeyParameter(Uint8List.fromList(List.generate(32, (_) => Random.secure().nextInt(256)))));
    final generator = ECKeyGenerator()..init(ParametersWithRandom(ECKeyGeneratorParameters(_curve), random));
    final pair = generator.generateKeyPair();
    return P256SoftwareKey._(pair.privateKey, pair.publicKey);
  }

  /// Restores a key saved with [toPrivateJwk].
  factory P256SoftwareKey.fromPrivateJwk(Map<String, Object?> jwk) {
    if (jwk['kty'] != 'EC' || jwk['crv'] != 'P-256') throw ArgumentError('Not a P-256 JWK');
    final d = _decodeInt(jwk['d'] as String);
    final q = _curve.curve.createPoint(_decodeInt(jwk['x'] as String), _decodeInt(jwk['y'] as String));
    return P256SoftwareKey._(ECPrivateKey(d, _curve), ECPublicKey(q, _curve));
  }

  static final _curve = ECCurve_secp256r1();
  final ECPrivateKey _private;
  final ECPublicKey _public;

  @override
  String get alg => 'ES256';

  @override
  Map<String, String> get publicJwk => {
    'kty': 'EC',
    'crv': 'P-256',
    'x': _encodeInt(_public.Q!.x!.toBigInteger()!),
    'y': _encodeInt(_public.Q!.y!.toBigInteger()!),
  };

  /// Includes the private scalar `d`. Store only in protected storage.
  Map<String, String> toPrivateJwk() => {...publicJwk, 'd': _encodeInt(_private.d!)};

  @override
  Future<Uint8List> sign(Uint8List message) async {
    // Deterministic ECDSA (RFC 6979) avoids depending on a random source for each signature.
    final signer = ECDSASigner(SHA256Digest(), HMac(SHA256Digest(), 64))
      ..init(true, PrivateKeyParameter<ECPrivateKey>(_private));
    final sig = signer.generateSignature(message) as ECSignature;
    return Uint8List.fromList([..._bytes32(sig.r), ..._bytes32(sig.s)]);
  }

  static Uint8List _bytes32(BigInt value) {
    final out = Uint8List(32);
    var v = value;
    for (var i = 31; i >= 0; i--) {
      out[i] = (v & BigInt.from(0xff)).toInt();
      v = v >> 8;
    }
    return out;
  }

  static String _encodeInt(BigInt v) => base64UrlNoPad(_bytes32(v));

  static BigInt _decodeInt(String b64) =>
      base64Url.decode(base64.normalize(b64)).fold(BigInt.zero, (acc, b) => (acc << 8) | BigInt.from(b));
}

String base64UrlNoPad(List<int> bytes) => base64Url.encode(bytes).replaceAll('=', '');

Future<String> signInstallJws(InstallKey key, String type, Map<String, Object?> payload) async {
  String enc(Object value) => base64UrlNoPad(utf8.encode(jsonEncode(value)));
  final input = '${enc({'alg': key.alg, 'typ': type})}.${enc(payload)}';
  final signature = await key.sign(Uint8List.fromList(utf8.encode(input)));
  return '$input.${base64UrlNoPad(signature)}';
}
