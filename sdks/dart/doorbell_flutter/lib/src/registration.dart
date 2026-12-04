import 'dart:io';

import 'package:doorbell/doorbell.dart';

import 'android_device.dart';

/// Registers an install with a gateway (the shape of `registerInstall` from `package:doorbell`).
typedef InstallRegistrar =
    Future<Registration> Function({
      required Uri gateway,
      String? invite,
      required String appId,
      required InstallKey key,
      HttpClient? client,
    });

/// The gateway is in `invite` mode and needs an invite code from its operator ([invalid] when the one
/// given was unknown, used or expired). Show an invite field and try again.
class InviteRequired implements Exception {
  const InviteRequired({required this.invalid});
  final bool invalid;

  @override
  String toString() => invalid ? 'The invite code was not accepted.' : 'This gateway needs an invite code.';
}

/// Connects this app install to [gateway]: creates the install key in the Android Keystore (or reuses it),
/// registers it with a signed challenge, checks the gateway answered with its own URLs and saves the
/// registration. Open gateways need no [invite]; on invite-only gateways this throws [InviteRequired].
Future<Registration> registerAndroidInstall({
  required Uri gateway,
  required String appId,
  String? invite,
  InstallRegistrar register = registerInstall,
  AndroidRegistrationStore store = const AndroidRegistrationStore(),
}) async {
  final key = await AndroidInstallKey.load(create: true);
  final Registration registration;
  try {
    registration = await register(
      gateway: gateway,
      invite: (invite == null || invite.trim().isEmpty) ? null : invite.trim(),
      appId: appId,
      key: key,
    );
  } on RegistrationException catch (e) {
    if (e.code == 'invite_required') throw const InviteRequired(invalid: false);
    if (e.code == 'invalid_invite') throw const InviteRequired(invalid: true);
    rethrow;
  }
  _checkSameGateway(registration, gateway);
  await store.save(registration);
  return registration;
}

/// For [DoorbellTunnel.onUnknownInstall]: registers the same Keystore key again on the gateway of
/// [previous] after it forgot the install (open gateways expire idle installs), and saves the result.
/// Returns null when the gateway needs an invite, so the tunnel stops and the app can ask the user.
Future<Registration?> reregisterAndroidInstall({
  required Registration previous,
  required String appId,
  InstallRegistrar register = registerInstall,
  AndroidRegistrationStore store = const AndroidRegistrationStore(),
}) async {
  final gateway = Uri.parse(issuerOf(previous.connectorUrl));
  final key = await AndroidInstallKey.load(create: false);
  final Registration registration;
  try {
    registration = await register(gateway: gateway, appId: appId, key: key);
  } on RegistrationException catch (e) {
    if (e.code == 'invite_required' || e.code == 'invalid_invite') return null;
    rethrow;
  }
  _checkSameGateway(registration, gateway);
  await store.save(registration);
  return registration;
}

void _checkSameGateway(Registration registration, Uri gateway) {
  final expected = issuerOf(gateway);
  if (issuerOf(registration.connectorUrl) != expected || issuerOf(registration.tunnelUrl) != expected) {
    throw StateError('Registration URLs did not match the gateway.');
  }
  final secure = registration.connectorUrl.scheme == 'https';
  if (secure != (registration.tunnelUrl.scheme == 'wss')) {
    throw StateError('Registration URLs did not match the gateway.');
  }
}
