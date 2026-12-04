import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';
import 'dart:typed_data';

import 'context.dart';
import 'grants.dart';
import 'keys.dart';
import 'registration.dart';
import 'server.dart';

const tunnelSubprotocol = 'doorbell.tunnel.v1';
const sdkName = 'doorbell-dart';
const sdkVersion = '0.1.0-dev.1';

/// Something worth showing in the app or a log. Never contains call contents.
sealed class TunnelEvent {
  const TunnelEvent();
}

class TunnelConnected extends TunnelEvent {
  const TunnelConnected({required this.catalogPublished});
  final bool catalogPublished;
}

class TunnelDisconnected extends TunnelEvent {
  const TunnelDisconnected(this.code, this.reason);
  final int? code;
  final String? reason;
}

class CatalogRejected extends TunnelEvent {
  const CatalogRejected(this.problems);
  final List<String> problems;
}

/// The gateway no longer knows this install (close code 4404), for example after idle-install expiry.
/// With [DoorbellTunnel.onUnknownInstall] the tunnel registers again; the connector URL then changes and
/// agents must be connected again.
class InstallUnknown extends TunnelEvent {
  const InstallUnknown(this.installId);
  final String installId;
}

/// The tunnel moved to a new registration after [InstallUnknown].
class InstallReregistered extends TunnelEvent {
  const InstallReregistered(this.registration);
  final Registration registration;
}

/// The app's side of the tunnel: dials the gateway, proves the install key, keeps the catalog current and
/// answers forwarded calls with [server].
class DoorbellTunnel {
  DoorbellTunnel({
    required Uri tunnelUrl,
    required String installId,
    required this.key,
    required this.server,
    this.pingInterval = const Duration(seconds: 60),
    this.onEvent,
    this.grants,
    this.onPairRequest,
    this.onUnknownInstall,
    this.canSendCall,
    this.onCallFinished,
    this.canSendPairApproval,
  }) : _tunnelUrl = tunnelUrl,
       _installId = installId,
       issuer = issuerOf(tunnelUrl);

  /// Registers this install again when the gateway reports it unknown (close 4404), typically by calling
  /// [registerInstall] with the same key and saving the result. Return null to stop instead. The new
  /// registration must be on the same gateway. Grants made for the old install are revoked on the device,
  /// because the gateway deleted them with the install.
  final Future<Registration?> Function()? onUnknownInstall;

  /// The device's grants. Required for OAuth connections (M2); without it only development tokens work.
  final GrantStore? grants;

  /// Asks the user about a new agent connection. Without it, pairing requests are rejected.
  final PairHandler? onPairRequest;

  /// Synchronously rechecks app policy immediately before sending a call reply.
  /// Returning false or throwing discards the reply without sending its contents.
  final bool Function(CallContext context)? canSendCall;

  /// Reports completion of a tunnel invocation and whether its reply was queued on the socket.
  /// The callback receives no arguments or result contents and must not throw.
  final void Function(CallContext context, bool sent)? onCallFinished;

  /// Synchronously rechecks app policy after an approved grant is persisted, before sending it.
  /// Returning false or throwing rejects the pairing and revokes the unpublished grant.
  final bool Function(PairRequest request, String grantId)? canSendPairApproval;

  final _calls = <String, CallContext>{};
  DateTime? _acceptUntil;
  int _acceptWindow = 0;
  String? _unpublishedGrantId;
  bool _pairingInProgress = false;

  /// Opens the "Accept new connection" window (at most 10 minutes; the gateway caps it too).
  void acceptNewConnections([Duration window = const Duration(minutes: 10)]) {
    final capped = window > const Duration(minutes: 10) ? const Duration(minutes: 10) : window;
    _acceptWindow++;
    _acceptUntil = DateTime.now().add(capped);
    final socket = _socket;
    if (socket != null) _send(socket, {'v': 1, 't': 'accept.set', 'until': _acceptUntil!.millisecondsSinceEpoch});
  }

  void stopAccepting() {
    _acceptWindow++;
    _acceptUntil = null;
    final socket = _socket;
    if (socket != null) _send(socket, {'v': 1, 't': 'accept.set', 'until': 0});
  }

  bool get isAccepting => _acceptUntil != null && _acceptUntil!.isAfter(DateTime.now());

  /// Revokes a connection on this device and tells the gateway. If the tunnel is down, the gateway learns
  /// on the next connect (the grant set differs, so it asks for the full set and drops the missing grant).
  Future<void> revokeGrant(String grantId) async {
    _cancelGrantCalls(grantId);
    await grants?.revoke(grantId, DateTime.now());
    final socket = _socket;
    if (socket != null) {
      _send(socket, {
        'v': 1,
        't': 'grant.sync',
        'revoked': [grantId],
      });
    }
  }

  Uri _tunnelUrl;
  String _installId;
  bool _installUnknown = false;

  Uri get tunnelUrl => _tunnelUrl;
  String get installId => _installId;
  final InstallKey key;
  final DoorbellServer server;
  final Duration pingInterval;
  final void Function(TunnelEvent event)? onEvent;

  /// The gateway origin the handshake must name; a challenge naming another gateway is refused.
  final String issuer;

  WebSocket? _socket;
  Timer? _pinger;
  bool _stopped = false;
  Completer<void>? _ready;
  bool _catalogReady = false;

  bool get isConnected => _catalogReady && _socket != null;

  /// Connects once. Completes when the gateway accepted the handshake (and the catalog, if it asked).
  Future<void> connect({String wakeReason = 'user'}) async {
    _stopped = false;
    final socket = await WebSocket.connect(tunnelUrl.toString(), protocols: [tunnelSubprotocol]);
    if (_stopped) {
      await socket.close(1000, 'Bye');
      throw const SocketException('Tunnel closed during connection');
    }
    if (socket.protocol != tunnelSubprotocol) {
      await socket.close(4400, 'Subprotocol');
      throw const SocketException('Gateway does not speak doorbell.tunnel.v1');
    }
    _cancelCalls();
    _socket = socket;
    _catalogReady = false;
    final ready = _ready = Completer<void>();
    socket.listen(
      (data) => data is String ? unawaited(_onFrame(socket, data, wakeReason)) : socket.close(4400, 'Binary'),
      onDone: () => _onClosed(socket),
      onError: (Object _) => _onClosed(socket),
      cancelOnError: true,
    );
    try {
      await ready.future.timeout(const Duration(seconds: 30));
    } catch (_) {
      await socket.close(1000, 'Handshake incomplete');
      rethrow;
    }
  }

  /// Keeps a connection open, reconnecting with capped exponential backoff, until [close].
  /// An admitted Android wake may label the first connection as [initialWakeReason] "push".
  Future<void> run({String initialWakeReason = 'user'}) async {
    var attempt = 0;
    var nextWakeReason = initialWakeReason;
    while (!_stopped) {
      try {
        if (!isConnected) {
          final reason = nextWakeReason;
          nextWakeReason = 'resume';
          await connect(wakeReason: reason);
          attempt = 0;
        }
        if (isConnected) await _closedSignal();
      } catch (_) {
        attempt++;
      }
      if (_stopped) break;
      if (_installUnknown) {
        switch (await _reregister()) {
          case true:
            attempt = 0;
            continue;
          case false:
            _stopped = true;
            break;
          case null:
            attempt++;
        }
        if (_stopped) break;
      }
      final seconds = min(60, pow(2, min(attempt, 6)).toInt());
      await Future<void>.delayed(Duration(milliseconds: seconds * 1000 ~/ 2 + Random().nextInt(seconds * 500 + 1)));
    }
  }

  Future<void> close() async {
    _stopped = true;
    _cancelCalls();
    _pinger?.cancel();
    final socket = _socket;
    if (socket != null) {
      _send(socket, {'v': 1, 't': 'bye', 'reason': 'update'});
      await socket.close(1000, 'Bye');
    }
  }

  /// Returns true when moved to a new registration, false to stop, null to retry later.
  Future<bool?> _reregister() async {
    onEvent?.call(InstallUnknown(_installId));
    final callback = onUnknownInstall;
    if (callback == null) return false;
    final Registration? next;
    try {
      next = await callback();
    } catch (_) {
      return null;
    }
    if (next == null || issuerOf(next.tunnelUrl) != issuer) return false;
    final store = grants;
    if (store != null) {
      for (final grant in await store.active()) {
        await store.revoke(grant.grantId, DateTime.now());
      }
    }
    _tunnelUrl = next.tunnelUrl;
    _installId = next.installId;
    _installUnknown = false;
    onEvent?.call(InstallReregistered(next));
    return true;
  }

  Completer<void>? _closed;
  Future<void> _closedSignal() => (_closed ??= Completer<void>()).future;

  void _onClosed(WebSocket socket) {
    if (_socket != socket) return;
    if (socket.closeCode == 4404) _installUnknown = true;
    _socket = null;
    _cancelCalls();
    _catalogReady = false;
    _pinger?.cancel();
    final ready = _ready;
    if (ready != null && !ready.isCompleted) {
      ready.completeError(SocketException('Tunnel closed: ${socket.closeCode} ${socket.closeReason}'));
    }
    onEvent?.call(TunnelDisconnected(socket.closeCode, socket.closeReason));
    final closed = _closed;
    _closed = null;
    closed?.complete();
  }

  Future<void> _onFrame(WebSocket socket, String text, String wakeReason) async {
    final Map<String, Object?> frame;
    try {
      frame = jsonDecode(text) as Map<String, Object?>;
    } catch (_) {
      return;
    }
    switch (frame['t']) {
      case 'challenge':
        final gw = frame['gw'] as String;
        if (gw != issuer) {
          await socket.close(4401, 'Unexpected gateway');
          return;
        }
        final message = ['doorbell-tunnel-v1', gw, installId, frame['nonce'], frame['ts']].join('\n');
        final sig = await key.sign(Uint8List.fromList(utf8.encode(message)));
        _send(socket, {
          'v': 1,
          't': 'hello',
          'installId': installId,
          'alg': key.alg,
          'sig': base64UrlNoPad(sig),
          'sdk': {'name': sdkName, 'version': sdkVersion},
          'app': {'id': server.catalog.app.id, 'version': server.catalog.app.version},
          'mcpVersions': ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26'],
          'catalogHash': server.catalog.hash,
          if (grants != null) 'grantsHash': grantsHash([for (final g in await _publishedGrants()) g.grantId]),
          'wake': {'reason': wakeReason},
        });
      case 'welcome':
        _pinger?.cancel();
        _pinger = Timer.periodic(pingInterval, (_) => _send(socket, {'v': 1, 't': 'ping', 'ts': _now()}));
        if (frame['needGrants'] == true && grants != null) {
          _send(socket, {
            'v': 1,
            't': 'grant.sync',
            'grants': [for (final g in await _publishedGrants()) g.jws],
          });
        }
        if (isAccepting) _send(socket, {'v': 1, 't': 'accept.set', 'until': _acceptUntil!.millisecondsSinceEpoch});
        if (frame['needCatalog'] == true) {
          _send(socket, {
            'v': 1,
            't': 'catalog.publish',
            'hash': server.catalog.hash,
            'catalog': server.catalog.toJson(),
          });
        } else {
          _completeReady(catalogPublished: false);
        }
      case 'catalog.ack':
        if (frame['accepted'] == true) {
          _completeReady(catalogPublished: true);
        } else {
          final problems = [
            for (final p in (frame['problems'] as List<Object?>? ?? const []))
              if (p is Map<String, Object?>) '${p['path']}: ${p['message']}',
          ];
          onEvent?.call(CatalogRejected(problems));
          final ready = _ready;
          if (ready != null && !ready.isCompleted) ready.completeError(StateError('Catalog rejected: $problems'));
        }
      case 'call':
        await _call(socket, frame);
      case 'cancel':
        if (_isCurrentOpen(socket)) _calls[frame['rid']]?.cancel();
      case 'pair.request':
        unawaited(_pair(socket, PairRequest.fromFrame(frame)));
      case 'grant.sync':
        if (!_isCurrentOpen(socket)) return;
        final revoked = (frame['revoked'] as List<Object?>? ?? const []).whereType<String>();
        for (final id in revoked) {
          _cancelGrantCalls(id);
        }
        for (final id in revoked) {
          await grants?.revoke(id, DateTime.now());
        }
      case 'ping':
        _send(socket, {'v': 1, 't': 'pong', 'ts': frame['ts'] ?? _now()});
      case 'bye':
        await socket.close(1000, 'Bye');
      default:
        break;
    }
  }

  bool _isCurrentOpen(WebSocket socket) => !_stopped && _socket == socket && socket.readyState == WebSocket.open;

  Future<void> _call(WebSocket socket, Map<String, Object?> frame) async {
    final rid = frame['rid'];
    if (!_isCurrentOpen(socket) || rid is! String || _calls.containsKey(rid)) return;
    CallContext? context;
    var sent = false;
    try {
      final reply = await server.handleTunnelCall(
        frame,
        onContext: (call) {
          context = call;
          _calls[rid] = call;
        },
      );
      final call = context;
      if (call == null || call.isCancelled || !_isCurrentOpen(socket)) return;
      if (!(canSendCall?.call(call) ?? true)) return;
      if (!call.isCancelled && _isCurrentOpen(socket)) sent = _send(socket, reply);
    } catch (_) {
      // Invalid frames and policy failures cannot produce a reply containing app data.
    } finally {
      final call = context;
      if (call != null) {
        if (identical(_calls[rid], call)) _calls.remove(rid);
        onCallFinished?.call(call, sent);
      }
    }
  }

  void _cancelCalls() {
    for (final call in _calls.values) {
      call.cancel();
    }
    _calls.clear();
  }

  void _cancelGrantCalls(String grantId) {
    for (final call in _calls.values) {
      if (call.grant.grantId == grantId) call.cancel();
    }
  }

  Future<List<StoredGrant>> _publishedGrants() async {
    final pending = _unpublishedGrantId;
    return [
      for (final grant in await grants!.active())
        if (grant.grantId != pending && grant.grantId != _unpublishedGrantId) grant,
    ];
  }

  Future<void> _pair(WebSocket socket, PairRequest request) async {
    Map<String, Object?> reject() => {'v': 1, 't': 'pair.result', 'pairId': request.pairId, 'approved': false};
    final handler = onPairRequest;
    final store = grants;
    if (!_isCurrentOpen(socket)) return;
    if (handler == null || store == null || _pairingInProgress || _unpublishedGrantId != null || !isAccepting) {
      _send(socket, reject());
      return;
    }

    final acceptWindow = _acceptWindow;
    bool canStillApprove() =>
        _isCurrentOpen(socket) &&
        _acceptWindow == acceptWindow &&
        isAccepting &&
        request.expiresAt.isAfter(DateTime.now());

    _pairingInProgress = true;
    var sent = false;
    try {
      if (!canStillApprove()) {
        _send(socket, reject());
        return;
      }
      final decision = await handler(request).timeout(request.expiresAt.difference(DateTime.now()));
      final scopes = [
        for (final scope in decision.scopes.toSet())
          if (request.scopes.contains(scope)) scope,
      ];
      if (!decision.approved || scopes.isEmpty || !canStillApprove()) {
        _send(socket, reject());
        return;
      }

      final now = DateTime.now();
      final grantId = newGrantId();
      final jws = await signGrant(key, {
        'grantId': grantId,
        'installId': installId,
        'clientId': request.clientId,
        'clientName': request.clientName,
        'scopes': scopes,
        'createdAt': now.millisecondsSinceEpoch,
        'pairId': request.pairId,
      });
      if (!canStillApprove()) {
        _send(socket, reject());
        return;
      }
      _unpublishedGrantId = grantId;
      await store.put(
        StoredGrant(
          grantId: grantId,
          clientId: request.clientId,
          clientName: request.clientName,
          scopes: scopes,
          createdAt: now,
          jws: jws,
        ),
      );
      if (!canStillApprove() || !(canSendPairApproval?.call(request, grantId) ?? true) || !canStillApprove()) {
        _send(socket, reject());
        return;
      }
      sent = _send(socket, {'v': 1, 't': 'pair.result', 'pairId': request.pairId, 'approved': true, 'grant': jws});
      if (sent) stopAccepting();
    } catch (_) {
      if (!sent && _isCurrentOpen(socket)) _send(socket, reject());
    } finally {
      final unpublished = _unpublishedGrantId;
      try {
        if (!sent && unpublished != null) await store.revoke(unpublished, DateTime.now());
        _unpublishedGrantId = null;
      } catch (_) {
        // Keep an unpublished grant out of reconnect sync if its local cleanup fails.
      } finally {
        _pairingInProgress = false;
      }
    }
  }

  void _completeReady({required bool catalogPublished}) {
    final ready = _ready;
    if (ready != null && !ready.isCompleted) {
      _catalogReady = true;
      ready.complete();
      onEvent?.call(TunnelConnected(catalogPublished: catalogPublished));
    }
  }

  bool _send(WebSocket socket, Map<String, Object?> frame) {
    if (socket.readyState != WebSocket.open) return false;
    socket.add(jsonEncode(frame));
    return true;
  }

  static int _now() => DateTime.now().millisecondsSinceEpoch;
}
