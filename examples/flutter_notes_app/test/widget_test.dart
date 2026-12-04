import 'dart:io';

import 'package:doorbell/doorbell.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_notes_app/main.dart';
import 'package:flutter_notes_app/notes.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  test('the notes catalog app ID is valid for gateway registration', () {
    expect(notesCatalog.app.id, matches(RegExp(r'^[a-z0-9]+([.-][a-z0-9]+)+$')));
  });

  test('the read-only notes tool returns the requested page and its next offset', () async {
    final context = CallContext(
      grant: const CallGrant(grantId: 'synthetic', clientId: 'synthetic', scopes: ['notes:read']),
      requestId: 'synthetic',
      deadline: DateTime.now().add(const Duration(seconds: 5)),
    );
    final tool = notesCatalog.tools.single;
    expect(await tool.handler({'limit': 1}, context), {
      'notes': [
        {'title': notes.first.title, 'text': notes.first.text},
      ],
      'nextOffset': 1,
    });
    expect(await tool.handler({'limit': 1, 'offset': 1}, context), {
      'notes': [
        {'title': notes.last.title, 'text': notes.last.text},
      ],
    });
  });

  testWidgets('shows setup and synthetic notes, with no invite field, and rejects nonlocal plaintext gateways', (
    tester,
  ) async {
    _mockEmptyDevice(tester);
    await tester.pumpWidget(const NotesApp());
    await tester.pumpAndSettle();
    expect(find.text('Doorbell Notes'), findsOneWidget);
    expect(find.text('Sample notes'), findsOneWidget);
    expect(find.text(notes.first.title), findsOneWidget);
    expect(find.byType(TextField), findsOneWidget);
    expect(find.text('Invite code'), findsNothing);

    await tester.enterText(find.byType(TextField), 'http://gateway.example');
    await tester.tap(find.text('Connect'));
    await tester.pumpAndSettle();
    expect(find.text('Enter an HTTPS gateway address.'), findsOneWidget);
  });

  testWidgets('registers without an invite, and shows the invite field only when the gateway asks', (tester) async {
    _mockEmptyDevice(tester);
    final invites = <String?>[];
    var inviteOnly = true;
    Future<Registration> register({
      required Uri gateway,
      String? invite,
      required String appId,
      required InstallKey key,
      HttpClient? client,
    }) async {
      invites.add(invite);
      expect(gateway.toString(), 'https://gateway.example');
      if (inviteOnly) throw const RegistrationException(403, 'invite_required');
      throw const RegistrationException(403, 'invalid_invite');
    }

    await tester.pumpWidget(NotesApp(register: register));
    await tester.pumpAndSettle();
    await tester.enterText(find.byType(TextField), 'https://gateway.example');
    await tester.tap(find.text('Connect'));
    await tester.pumpAndSettle();
    expect(invites, [null]);
    expect(find.text('This gateway needs an invite code from its operator.'), findsOneWidget);
    expect(find.text('Invite code'), findsOneWidget);

    await tester.tap(find.text('Connect'));
    await tester.pumpAndSettle();
    expect(find.text('Enter the invite code from the gateway operator.'), findsOneWidget);
    expect(invites, [null]);

    inviteOnly = false;
    await tester.enterText(find.byType(TextField).last, 'inv_synthetic');
    await tester.tap(find.text('Connect'));
    await tester.pumpAndSettle();
    expect(invites, [null, 'inv_synthetic']);
    expect(find.text('That invite code was not accepted. Check it with the gateway operator.'), findsOneWidget);
  });
}

void _mockEmptyDevice(WidgetTester tester) {
  const channel = MethodChannel('dev.doorbell/android');
  final messenger = tester.binding.defaultBinaryMessenger;
  messenger.setMockMethodCallHandler(channel, (call) async {
    final args = call.arguments as Map<Object?, Object?>?;
    return switch (call.method) {
      'read' => null,
      'loadInstallKey' when args?['create'] == true => {'kty': 'EC', 'crv': 'P-256', 'x': 'x', 'y': 'y'},
      _ => throw MissingPluginException(call.method),
    };
  });
  addTearDown(() => messenger.setMockMethodCallHandler(channel, null));
}
