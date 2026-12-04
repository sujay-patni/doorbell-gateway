import 'dart:async';

import 'package:doorbell/doorbell.dart';
import 'package:flutter/services.dart';

const _hints = EventChannel('dev.doorbell/android/wake');
const _android = MethodChannel('dev.doorbell/android');

/// Fixed wake indications from the opt-in Android bridge. One Flutter engine receives them per
/// process. A hint queued while Dart is suspended still has to pass native expiry on receipt.
final Stream<void> androidWakeSignals = _hints
    .receiveBroadcastStream()
    .asyncMap((hint) => hint == 'wake' ? _android.invokeMethod<bool>('takeWakeSignal') : Future.value(false))
    .where((accepted) => accepted == true)
    .map<void>((_) {});

/// Reconciles the host's visibility and admitted signals with a single tunnel.
///
/// The host owns registration, tool policy and pairing decisions. [createTunnel] returns a fresh
/// tunnel for its existing registration, or null while the host cannot connect. With no [signals]
/// the tunnel is foreground-only. The host also owns any OS-scheduled background lifetime.
class DoorbellWakeCoordinator {
  DoorbellWakeCoordinator({required this.createTunnel, Stream<void>? signals, this.onFailure}) {
    _signals = signals?.listen((_) {
      if (_disposed || _foreground || _background != null) return;
      _background = Timer(backgroundWindow, () {
        _background = null;
        unawaited(_reconcile());
      });
      unawaited(_reconcile());
    }, onError: (Object _) => onFailure?.call());
  }

  static const backgroundWindow = Duration(minutes: 3);
  final DoorbellTunnel? Function() createTunnel;

  /// Reports a local bridge or tunnel lifecycle failure, without exposing error contents.
  final void Function()? onFailure;
  StreamSubscription<void>? _signals;
  Timer? _background;
  DoorbellTunnel? _tunnel;
  Future<void> _changes = Future.value();
  bool _foreground = false;
  bool _disposed = false;

  /// True during a foreground session or its bounded, admitted background session.
  bool get available => !_disposed && (_foreground || _background != null);

  /// Call once the host can use its existing registration, and on visibility changes.
  Future<void> setForeground(bool visible) {
    if (_disposed) return _changes;
    _foreground = visible;
    return _reconcile();
  }

  Future<void> dispose() async {
    _disposed = true;
    _background?.cancel();
    _background = null;
    final subscription = _signals;
    _signals = null;
    final stopping = _reconcile();
    await subscription?.cancel();
    await stopping;
  }

  Future<void> _reconcile() {
    _changes = _changes
        .then((_) async {
          if (!available) {
            final old = _tunnel;
            _tunnel = null;
            await old?.close();
            return;
          }
          if (_tunnel != null) return;
          final tunnel = createTunnel();
          if (tunnel == null) return;
          _tunnel = tunnel;
          unawaited(_run(tunnel, _foreground ? 'user' : 'push'));
        })
        .then<void>((_) {}, onError: (Object _, StackTrace _) => onFailure?.call());
    return _changes;
  }

  Future<void> _run(DoorbellTunnel tunnel, String reason) async {
    try {
      await tunnel.run(initialWakeReason: reason);
    } catch (_) {
      onFailure?.call();
    } finally {
      if (identical(_tunnel, tunnel)) _tunnel = null;
    }
  }
}
