import 'dart:async';

import 'package:doorbell/doorbell.dart';
import 'package:doorbell_flutter/doorbell_flutter.dart';
import 'package:fake_async/fake_async.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

class _Tunnel extends Fake implements DoorbellTunnel {
  final _done = Completer<void>();
  String? reason;
  int closes = 0;

  @override
  Future<void> run({String initialWakeReason = 'user'}) {
    reason = initialWakeReason;
    return _done.future;
  }

  @override
  Future<void> close() async {
    closes++;
    _done.complete();
  }
}

void main() {
  final binding = TestWidgetsFlutterBinding.ensureInitialized();

  test('an absent wake provider is foreground-only', () async {
    final tunnels = <_Tunnel>[];
    final coordinator = DoorbellWakeCoordinator(
      createTunnel: () {
        final tunnel = _Tunnel();
        tunnels.add(tunnel);
        return tunnel;
      },
    );

    await coordinator.setForeground(false);
    expect(tunnels, isEmpty);
    await coordinator.setForeground(true);
    expect(tunnels.single.reason, 'user');
    await coordinator.setForeground(false);
    expect(coordinator.available, isFalse);
    expect(tunnels.single.closes, 1);

    await coordinator.setForeground(true);
    expect(tunnels, hasLength(2));
    expect(tunnels.last.reason, 'user');
    await coordinator.dispose();
    expect(tunnels.last.closes, 1);
    expect(coordinator.available, isFalse);
  });

  test('an admitted wake starts one bounded tunnel without extending it on repeats', () {
    fakeAsync((time) {
      final signals = StreamController<void>.broadcast(sync: true);
      final tunnels = <_Tunnel>[];
      final coordinator = DoorbellWakeCoordinator(
        createTunnel: () {
          final tunnel = _Tunnel();
          tunnels.add(tunnel);
          return tunnel;
        },
        signals: signals.stream,
      );

      signals.add(null);
      time.flushMicrotasks();
      expect(tunnels.single.reason, 'push');
      time.elapse(const Duration(minutes: 2));
      signals.add(null);
      time.flushMicrotasks();
      expect(tunnels, hasLength(1));
      expect(tunnels.single.closes, 0);
      time.elapse(const Duration(minutes: 1));
      expect(tunnels.single.closes, 1);

      unawaited(coordinator.dispose());
      expect(coordinator.available, isFalse);
      unawaited(signals.close());
      time.flushMicrotasks();
    });
  });

  test('foreground takes over a live wake and stopping closes it once', () {
    fakeAsync((time) {
      final signals = StreamController<void>.broadcast(sync: true);
      final tunnel = _Tunnel();
      final coordinator = DoorbellWakeCoordinator(createTunnel: () => tunnel, signals: signals.stream);

      signals.add(null);
      time.flushMicrotasks();
      unawaited(coordinator.setForeground(true));
      time.elapse(DoorbellWakeCoordinator.backgroundWindow);
      expect(tunnel.reason, 'push');
      expect(tunnel.closes, 0);
      expect(coordinator.available, isTrue);

      unawaited(coordinator.setForeground(false));
      time.flushMicrotasks();
      expect(tunnel.closes, 1);
      unawaited(coordinator.dispose());
      unawaited(signals.close());
      time.flushMicrotasks();
    });
  });

  test('the bridge delivers only a fixed hint that native still considers fresh', () async {
    const hints = MethodChannel('dev.doorbell/android/wake');
    const device = MethodChannel('dev.doorbell/android');
    final messenger = binding.defaultBinaryMessenger;
    var takes = 0;
    var deliveries = 0;
    messenger.setMockMethodCallHandler(hints, (_) async => null);
    messenger.setMockMethodCallHandler(device, (call) async {
      expect(call.method, 'takeWakeSignal');
      takes++;
      return takes == 1;
    });
    addTearDown(() {
      messenger.setMockMethodCallHandler(hints, null);
      messenger.setMockMethodCallHandler(device, null);
    });

    final subscription = androidWakeSignals.listen((_) => deliveries++);
    await Future<void>.delayed(Duration.zero);
    for (final hint in ['unrelated', 'wake', 'wake']) {
      await messenger.handlePlatformMessage(
        hints.name,
        const StandardMethodCodec().encodeSuccessEnvelope(hint),
        (_) {},
      );
      await Future<void>.delayed(Duration.zero);
    }
    expect(takes, 2);
    expect(deliveries, 1);
    await subscription.cancel();
  });
}
