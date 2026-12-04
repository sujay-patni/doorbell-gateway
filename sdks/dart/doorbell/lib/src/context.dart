import 'dart:async';

/// The grant a call arrives under. Built by the SDK from the tunnel frame, never from call arguments.
class CallGrant {
  const CallGrant({required this.grantId, required this.clientId, required this.scopes, this.clientName});

  factory CallGrant.fromJson(Map<String, Object?> json) => CallGrant(
    grantId: json['grantId'] as String,
    clientId: json['clientId'] as String,
    clientName: json['clientName'] as String?,
    scopes: [for (final s in json['scopes'] as List<Object?>) s as String],
  );

  final String grantId;
  final String clientId;
  final String? clientName;
  final List<String> scopes;
}

/// Passed to every handler (App Contract H1). Contains no tokens.
class CallContext {
  CallContext({required this.grant, required this.requestId, required this.deadline, this.clientInfoName});

  final CallGrant grant;
  final String requestId;
  final DateTime deadline;

  /// The agent's self-reported client name (for display and audit only; not authenticated).
  final String? clientInfoName;

  final _cancelled = Completer<void>();

  /// True once the gateway cancelled the call (agent gone or deadline passed). Long handlers should stop.
  bool get isCancelled => _cancelled.isCompleted || !deadline.isAfter(DateTime.now());

  /// Completes when [cancel] is called. Use [deadline] to also bound waiting.
  Future<void> get whenCancelled => _cancelled.future;

  void cancel() {
    if (!_cancelled.isCompleted) _cancelled.complete();
  }
}

/// Throw from a handler to refuse a call. The agent sees [message] as a tool error (`isError: true`).
class ToolRefusal implements Exception {
  const ToolRefusal(this.message);
  final String message;

  @override
  String toString() => message;
}
