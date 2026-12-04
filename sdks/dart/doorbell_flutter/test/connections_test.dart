import 'package:doorbell/doorbell.dart';
import 'package:doorbell_flutter/doorbell_flutter.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  final url = Uri.parse('https://gateway.example/i/example/mcp');

  testWidgets('copies the connector address and reports changes to the pairing switch', (tester) async {
    String? copied;
    final messenger = tester.binding.defaultBinaryMessenger;
    messenger.setMockMethodCallHandler(SystemChannels.platform, (call) async {
      if (call.method == 'Clipboard.setData') copied = (call.arguments as Map<Object?, Object?>)['text'] as String;
      return null;
    });
    addTearDown(() => messenger.setMockMethodCallHandler(SystemChannels.platform, null));

    final accepting = <bool>[];
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: DoorbellConnections(
            connectorUrl: url,
            connected: true,
            accepting: false,
            grants: const [],
            scopes: const [],
            onAcceptingChanged: accepting.add,
            onRevoke: (_) async {},
          ),
        ),
      ),
    );

    expect(find.text('Gateway connected'), findsOneWidget);
    expect(find.text('No connections yet.'), findsOneWidget);
    await tester.tap(find.byTooltip('Copy connector URL'));
    await tester.pumpAndSettle();
    expect(copied, url.toString());

    await tester.tap(find.byType(Switch));
    expect(accepting, [true]);
  });

  testWidgets('shows only active grants and revokes the selected connection after confirmation', (tester) async {
    final active = StoredGrant(
      grantId: 'active',
      clientId: 'test-client',
      clientName: 'Example agent',
      scopes: const ['notes:read'],
      createdAt: DateTime(2026),
      jws: 'synthetic',
    );
    final revoked = StoredGrant(
      grantId: 'revoked',
      clientId: 'other-test-client',
      clientName: 'Revoked agent',
      scopes: const ['notes:read'],
      createdAt: DateTime(2026),
      jws: 'synthetic',
      revokedAt: DateTime(2026, 1, 2),
    );
    final revocations = <String>[];
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: DoorbellConnections(
            connectorUrl: url,
            connected: false,
            accepting: false,
            grants: [active, revoked],
            scopes: const [Scope('notes:read', 'Read notes', 'Read your notes.')],
            onAcceptingChanged: (_) {},
            onRevoke: (id) async => revocations.add(id),
          ),
        ),
      ),
    );

    expect(tester.widget<Switch>(find.byType(Switch)).onChanged, isNull);
    expect(find.text('Example agent'), findsOneWidget);
    expect(find.text('Read notes'), findsOneWidget);
    expect(find.text('Revoked agent'), findsNothing);
    final revoke = find.byTooltip('Revoke connection for Example agent');

    await tester.tap(revoke);
    await tester.pumpAndSettle();
    await tester.tap(find.text('Cancel'));
    await tester.pumpAndSettle();
    expect(revocations, isEmpty);

    await tester.tap(revoke);
    await tester.pumpAndSettle();
    await tester.tap(find.text('Revoke'));
    await tester.pumpAndSettle();
    expect(revocations, ['active']);
  });
}
