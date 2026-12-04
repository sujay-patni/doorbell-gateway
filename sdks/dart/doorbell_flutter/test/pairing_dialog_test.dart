import 'dart:async';

import 'package:doorbell/doorbell.dart';
import 'package:doorbell_flutter/doorbell_flutter.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

const _read = Scope('notes:read', 'Read notes', 'Read your saved notes.');
const _write = Scope('notes:write', 'Edit notes', 'Change your saved notes.');

Future<Completer<PairDecision>> _open(
  WidgetTester tester, {
  required Future<bool> Function() authenticate,
  Duration expiresIn = const Duration(minutes: 2),
  String registration = 'cimd',
  List<String> requestedScopes = const ['notes:read', 'notes:write', 'unknown:read'],
}) async {
  final decision = Completer<PairDecision>();
  await tester.pumpWidget(
    MaterialApp(
      home: Builder(
        builder: (context) => TextButton(
          onPressed: () async {
            decision.complete(
              await showDoorbellPairingDialog(
                context,
                request: PairRequest(
                  pairId: 'pair-1',
                  code: 'TULIP-42',
                  clientId: 'https://client.example/identity.json',
                  clientName: 'Example agent',
                  registration: registration,
                  scopes: requestedScopes,
                  expiresAt: DateTime.now().add(expiresIn),
                ),
                scopes: const [_read, _write],
                authenticate: authenticate,
              ),
            );
          },
          child: const Text('Open'),
        ),
      ),
    ),
  );
  await tester.tap(find.text('Open'));
  await tester.pumpAndSettle();
  return decision;
}

void main() {
  testWidgets('shows the CIMD host and matching code and grants only selected catalog scopes', (tester) async {
    var authenticated = 0;
    final decision = await _open(
      tester,
      authenticate: () async {
        authenticated++;
        return true;
      },
    );

    expect(find.text('Example agent'), findsOneWidget);
    expect(find.text('client.example'), findsOneWidget);
    expect(find.text('TULIP-42'), findsOneWidget);
    expect(find.text('unknown:read'), findsNothing);
    final approve = find.widgetWithText(FilledButton, 'Approve');
    expect(tester.widget<FilledButton>(approve).onPressed, isNull);

    await tester.tap(find.text('Read notes'));
    await tester.pumpAndSettle();
    await tester.tap(approve);
    await tester.pumpAndSettle();

    expect((await decision.future).scopes, ['notes:read']);
    expect(authenticated, 1);
  });

  testWidgets('failed biometrics leaves DCR approval open and rejection grants nothing', (tester) async {
    final decision = await _open(tester, authenticate: () async => false, registration: 'dcr');
    await tester.pumpAndSettle();

    expect(find.text('Unverified client name'), findsOneWidget);
    await tester.tap(find.text('Read notes'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Approve'));
    await tester.pumpAndSettle();

    expect(find.text('Biometric verification did not complete. Try again or reject.'), findsOneWidget);
    await tester.tap(find.text('Reject'));
    await tester.pumpAndSettle();
    expect((await decision.future).approved, isFalse);
  });

  testWidgets('expiry dismisses the request while authentication is pending', (tester) async {
    final biometricResult = Completer<bool>();
    final decision = await _open(
      tester,
      authenticate: () => biometricResult.future,
      expiresIn: const Duration(seconds: 10),
    );
    await tester.pumpAndSettle();

    await tester.tap(find.text('Read notes'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Approve'));
    await tester.pumpAndSettle();
    expect(find.text('Verifying…'), findsOneWidget);

    await tester.pump(const Duration(seconds: 10));
    await tester.pumpAndSettle();
    expect((await decision.future).approved, isFalse);
    expect(find.text('New connection'), findsNothing);
    biometricResult.complete(true);
    await tester.pumpAndSettle();
    expect(find.text('Open'), findsOneWidget);
  });

  testWidgets('silently rejects a request without any known scope', (tester) async {
    final decision = await _open(
      tester,
      authenticate: () async => throw StateError('Unexpected authentication'),
      requestedScopes: const ['unknown:read'],
    );
    await tester.pumpAndSettle();

    expect((await decision.future).approved, isFalse);
    expect(find.text('New connection'), findsNothing);
  });
}
