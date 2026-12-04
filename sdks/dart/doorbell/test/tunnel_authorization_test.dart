import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:doorbell/doorbell.dart';
import 'package:test/test.dart';

DoorbellCatalog _catalog(ToolHandler handler) => DoorbellCatalog(
  app: const AppInfo(id: 'dev.doorbell.test', name: 'Synthetic', version: '1.0.0'),
  scopes: const [Scope('synthetic:read', 'Read', 'Read synthetic data')],
  tools: [
    ToolSpec(
      name: 'read',
      description: 'Read a synthetic value',
      scope: 'synthetic:read',
      inputSchema: const {'type': 'object'},
      annotations: const ToolAnnotations.read(),
      handler: handler,
    ),
  ],
);

Future<_Gateway> _connect(
  DoorbellServer server, {
  bool Function(CallContext)? canSendCall,
  void Function(CallContext, bool)? onCallFinished,
  GrantStore? grants,
  bool Function(PairRequest, String)? canSendPairApproval,
}) async {
  final http = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
  addTearDown(() => http.close(force: true));
  final peer = Completer<_Gateway>();
  final tunnel = DoorbellTunnel(
    tunnelUrl: Uri.parse('ws://127.0.0.1:${http.port}/t/synthetic'),
    installId: 'synthetic',
    key: P256SoftwareKey.generate(),
    server: server,
    canSendCall: canSendCall,
    onCallFinished: onCallFinished,
    grants: grants,
    onPairRequest: (_) async => const PairDecision.approve(['synthetic:read']),
    canSendPairApproval: canSendPairApproval,
  );
  addTearDown(tunnel.close);
  http.listen((request) async {
    final socket = await WebSocketTransformer.upgrade(request, protocolSelector: (_) => 'doorbell.tunnel.v1');
    final gateway = _Gateway(socket, tunnel);
    addTearDown(gateway.frames.cancel);
    gateway.send({'t': 'challenge', 'gw': 'http://127.0.0.1:${http.port}', 'nonce': 'synthetic', 'ts': 0});
    await gateway.next('hello');
    gateway.send({'t': 'welcome', 'needCatalog': false});
    peer.complete(gateway);
  });
  await tunnel.connect();
  return peer.future;
}

class _Gateway {
  _Gateway(this.socket, this.tunnel)
    : frames = StreamIterator(socket.map((message) => jsonDecode(message as String) as Map<String, Object?>));

  final WebSocket socket;
  final DoorbellTunnel tunnel;
  final StreamIterator<Map<String, Object?>> frames;

  void send(Map<String, Object?> frame) => socket.add(jsonEncode({'v': 1, ...frame}));

  Future<Map<String, Object?>> next(String type) async {
    expect(await frames.moveNext().timeout(const Duration(seconds: 3)), isTrue);
    final frame = frames.current;
    expect(frame['t'], type);
    return frame;
  }

  void call({int seconds = 5, String tool = 'read'}) => send({
    't': 'call',
    'rid': 'synthetic-call',
    'deadline': DateTime.now().add(Duration(seconds: seconds)).millisecondsSinceEpoch,
    'grant': {
      'grantId': 'synthetic-grant',
      'clientId': 'synthetic-client',
      'scopes': ['synthetic:read'],
    },
    'mcp': {
      'method': 'tools/call',
      'name': tool,
      'params': {'name': tool},
    },
  });

  void pair(String id) => send({
    't': 'pair.request',
    'pairId': id,
    'code': '0000',
    'client': {'clientId': 'synthetic-client', 'name': 'Synthetic'},
    'scopes': ['synthetic:read'],
    'expiresAt': DateTime.now().add(const Duration(seconds: 5)).millisecondsSinceEpoch,
  });

  Future<void> barrier() async {
    send({'t': 'ping'});
    await next('pong');
  }
}

class _DelayedGrantStore extends MemoryGrantStore {
  final putStarted = Completer<String>();
  final releasePut = Completer<void>();
  final revoked = Completer<String>();

  @override
  Future<void> put(StoredGrant grant) async {
    await super.put(grant);
    if (putStarted.isCompleted) return;
    putStarted.complete(grant.grantId);
    await releasePut.future;
  }

  @override
  Future<void> revoke(String grantId, DateTime at) async {
    await super.revoke(grantId, at);
    revoked.complete(grantId);
  }
}

void main() {
  test('admission precedes tool lookup and the last check can discard a completed reply', () async {
    final admitted = <CallContext>[];
    final finished = <(CallContext, bool)>[];
    var handlerCalls = 0;
    var active = true;
    var invalidateAfterHandling = true;
    final discarded = Completer<void>();
    final gateway = await _connect(
      DoorbellServer(
        catalog: _catalog((_, context) async {
          expect(context, same(admitted.last));
          handlerCalls++;
          return {'value': 'synthetic-result'};
        }),
        checkGrant: (_) => true,
        authorizeCall: (context) {
          admitted.add(context);
          return active;
        },
        onAudit: (event) {
          if (event.outcome == 'ok' && invalidateAfterHandling) active = false;
        },
      ),
      canSendCall: (context) {
        expect(context, same(admitted.last));
        return active;
      },
      onCallFinished: (context, sent) {
        finished.add((context, sent));
        if (!sent) discarded.complete();
      },
    );

    gateway.call();
    await discarded.future;
    await gateway.barrier();
    expect(finished.single, (admitted.single, false));
    expect(handlerCalls, 1);

    active = true;
    invalidateAfterHandling = false;
    gateway.call(tool: 'unknown');
    expect((await gateway.next('result'))['outcome'], 'error');
    expect(admitted, hasLength(2));
    expect(handlerCalls, 1);

    gateway.call();
    expect((await gateway.next('result'))['outcome'], 'result');
    expect(admitted, hasLength(3));
    expect(admitted[2], isNot(same(admitted[0])));
    expect(finished.map((entry) => entry.$2), [false, true, true]);
  });

  for (final expire in [false, true]) {
    test('${expire ? 'deadline' : 'cancel'} bounds admission and duplicate calls do not replace it', () async {
      final started = Completer<CallContext>();
      final releaseAdmission = Completer<bool>();
      final finished = Completer<CallContext>();
      var admissions = 0;
      var handlerCalls = 0;
      final gateway = await _connect(
        DoorbellServer(
          catalog: _catalog((_, _) async {
            handlerCalls++;
            return {'value': 'synthetic-result'};
          }),
          checkGrant: (_) => true,
          authorizeCall: (context) {
            if (++admissions != 1) return true;
            started.complete(context);
            return releaseAdmission.future;
          },
        ),
        canSendCall: (_) => true,
        onCallFinished: (context, sent) {
          if (!sent) finished.complete(context);
        },
      );

      gateway.call(seconds: expire ? 1 : 5);
      final original = await started.future;
      gateway.call();
      await gateway.barrier();
      expect(admissions, 1);
      if (!expire) gateway.send({'t': 'cancel', 'rid': original.requestId});
      expect(await finished.future.timeout(const Duration(seconds: 3)), same(original));
      expect(original.isCancelled, isTrue);
      expect(handlerCalls, 0);

      gateway.call();
      expect((await gateway.next('result'))['outcome'], 'result');
      releaseAdmission.complete(true);
      await gateway.barrier();
      expect(admissions, 2);
      expect(handlerCalls, 1);
    });
  }

  test('revocation cancels an active handler without sending its late result', () async {
    final started = Completer<CallContext>();
    final releaseHandler = Completer<Object>();
    final finished = Completer<bool>();
    final gateway = await _connect(
      DoorbellServer(
        catalog: _catalog((_, context) {
          started.complete(context);
          return releaseHandler.future;
        }),
        checkGrant: (_) => true,
      ),
      onCallFinished: (_, sent) => finished.complete(sent),
    );

    gateway.call();
    final context = await started.future;
    await gateway.tunnel.revokeGrant(context.grant.grantId);
    expect(await finished.future, isFalse);
    expect(context.isCancelled, isTrue);
    expect((await gateway.next('grant.sync'))['revoked'], [context.grant.grantId]);
    releaseHandler.complete({'value': 'synthetic-result'});
    await gateway.barrier();
  });

  for (final resetWindow in [false, true]) {
    test(
      '${resetWindow ? 'reopening pairing' : 'app policy change'} discards a grant persisted while pending',
      () async {
        final grants = _DelayedGrantStore();
        var allowed = false;
        var checks = 0;
        final gateway = await _connect(
          DoorbellServer(catalog: _catalog((_, _) async => <String, Object?>{}), checkGrant: (_) => false),
          grants: grants,
          canSendPairApproval: (request, grantId) {
            checks++;
            expect(request.pairId, allowed ? 'new' : 'old');
            expect(grantId, isNotEmpty);
            return allowed;
          },
        );
        gateway.tunnel.acceptNewConnections();
        await gateway.next('accept.set');
        gateway.pair('old');
        final attempted = await grants.putStarted.future;
        if (resetWindow) {
          gateway.tunnel.stopAccepting();
          await gateway.next('accept.set');
          gateway.tunnel.acceptNewConnections();
          await gateway.next('accept.set');
        }
        grants.releasePut.complete();
        final denied = await gateway.next('pair.result');
        expect(denied['approved'], isFalse);
        expect(denied, isNot(contains('grant')));
        expect(await grants.revoked.future, attempted);
        expect(await grants.active(), isEmpty);
        expect(checks, resetWindow ? 0 : 1);

        allowed = true;
        gateway.pair('new');
        final accepted = await gateway.next('pair.result');
        expect(accepted['approved'], isTrue);
        expect(accepted['grant'], isA<String>());
        await gateway.next('accept.set');
        expect(await grants.active(), hasLength(1));
      },
    );
  }
}
