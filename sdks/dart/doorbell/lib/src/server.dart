import 'dart:async';
import 'dart:convert';

import 'catalog.dart';
import 'context.dart';
import 'grants.dart';
import 'schema.dart';

/// Decides whether a grant forwarded by the gateway is still valid on this device.
/// The phone is the authority: return false for unknown or revoked grants.
typedef GrantCheck = FutureOr<bool> Function(CallGrant grant);

/// Additional app admission policy for a specific call, after the grant check and before argument validation.
typedef CallAuthorization = FutureOr<bool> Function(CallContext context);

/// One call, as recorded for the app's own audit log. Contains no arguments or results.
class AuditEvent {
  const AuditEvent({
    required this.requestId,
    required this.grantId,
    required this.clientId,
    required this.method,
    required this.name,
    required this.outcome,
    required this.duration,
  });

  final String requestId;
  final String grantId;
  final String clientId;
  final String method;
  final String name;

  /// `ok`, `refused` (tool refusal), `invalid` (arguments), `denied` (grant/scope), `error` (handler failed).
  final String outcome;
  final Duration duration;
}

/// Runs calls the gateway forwards: checks the grant and scope again, validates arguments, runs the handler
/// and shapes the MCP result. Transport-independent; [DoorbellTunnel] feeds it.
class DoorbellServer {
  DoorbellServer({required this.catalog, required this.checkGrant, this.authorizeCall, this.onAudit});

  /// For development and tests: accepts only the gateway's development grant (`grantId: dev`).
  /// M2 replaces this with on-device grants.
  factory DoorbellServer.development(DoorbellCatalog catalog, {void Function(AuditEvent)? onAudit}) =>
      DoorbellServer(catalog: catalog, checkGrant: (g) => g.grantId == 'dev', onAudit: onAudit);

  /// Accepts only grants this device holds and has not revoked, for the same client, with no scope the
  /// device did not approve. [allowDevelopmentGrant] also accepts development tokens (never in production).
  factory DoorbellServer.withGrants(
    DoorbellCatalog catalog,
    GrantStore store, {
    bool allowDevelopmentGrant = false,
    CallAuthorization? authorizeCall,
    void Function(AuditEvent)? onAudit,
  }) => DoorbellServer(
    catalog: catalog,
    authorizeCall: authorizeCall,
    onAudit: onAudit,
    checkGrant: (g) async {
      if (g.grantId == 'dev') return allowDevelopmentGrant;
      final held = await store.find(g.grantId);
      return held != null && held.isActive && held.clientId == g.clientId && g.scopes.every(held.scopes.contains);
    },
  );

  final DoorbellCatalog catalog;
  final GrantCheck checkGrant;
  final CallAuthorization? authorizeCall;
  final void Function(AuditEvent event)? onAudit;
  final Map<String, CallContext> _running = {};

  static const _genericFailure = 'The app could not complete this request.';

  /// Handles a `call` frame and returns the `result` frame.
  Future<Map<String, Object?>> handleCall(Map<String, Object?> frame) => _handleCall(frame);

  /// Runs a tunnel call and lets the transport keep its exact context through response delivery.
  Future<Map<String, Object?>> handleTunnelCall(
    Map<String, Object?> frame, {
    required void Function(CallContext) onContext,
  }) => _handleCall(frame, onContext: onContext);

  Future<Map<String, Object?>> _handleCall(Map<String, Object?> frame, {void Function(CallContext)? onContext}) async {
    final rid = frame['rid'] as String;
    final started = DateTime.now();
    final grant = CallGrant.fromJson(frame['grant'] as Map<String, Object?>);
    final mcp = frame['mcp'] as Map<String, Object?>;
    final method = mcp['method'] as String;
    final params = mcp['params'] is Map<String, Object?>
        ? mcp['params'] as Map<String, Object?>
        : const <String, Object?>{};
    final clientInfo = mcp['clientInfo'];
    final context = CallContext(
      grant: grant,
      requestId: rid,
      deadline: DateTime.fromMillisecondsSinceEpoch(frame['deadline'] as int),
      clientInfoName: clientInfo is Map<String, Object?> ? clientInfo['name'] as String? : null,
    );
    var name = '';
    var outcome = 'error';

    Map<String, Object?> result(Map<String, Object?> r) => {
      'v': 1,
      't': 'result',
      'rid': rid,
      'outcome': 'result',
      'result': r,
    };
    Map<String, Object?> error(int code, String message) => {
      'v': 1,
      't': 'result',
      'rid': rid,
      'outcome': 'error',
      'error': {'code': code, 'message': message},
    };
    Map<String, Object?> toolError(String message) => result({
      'content': [
        {'type': 'text', 'text': message},
      ],
      'isError': true,
    });

    if (_running.containsKey(rid)) return error(-32600, _genericFailure);
    _running[rid] = context;
    try {
      onContext?.call(context);
      final admitted = await _whileActive(context, () async {
        if (!await checkGrant(grant) || context.isCancelled) return false;
        return await authorizeCall?.call(context) ?? true;
      });
      if (!admitted || context.isCancelled) {
        outcome = 'denied';
        return error(-32602, method == 'tools/call' ? 'Unknown tool' : 'Resource not found');
      }
      final allowed = catalog.expand(grant.scopes);

      if (method == 'tools/call') {
        name = params['name'] is String ? params['name'] as String : '';
        final tool = catalog.tools.where((t) => t.name == name).firstOrNull;
        if (tool == null || mcp['name'] != name || !allowed.contains(tool.scope)) {
          outcome = 'denied';
          return error(-32602, 'Unknown tool: $name');
        }
        final rawArgs = params['arguments'];
        final args = rawArgs is Map<String, Object?> ? rawArgs : <String, Object?>{};
        final problems = validateJson(args, tool.inputSchema);
        if (problems.isNotEmpty) {
          outcome = 'invalid';
          return toolError('Invalid arguments: ${problems.take(5).join('; ')}');
        }
        try {
          final out = await _whileActive(context, () => tool.handler(args, context));
          final Map<String, Object?> shaped;
          if (out is ToolResult) {
            shaped = out.toJson();
          } else if (out is Map<String, Object?>) {
            shaped = {
              'content': [
                {'type': 'text', 'text': jsonEncode(out)},
              ],
              'structuredContent': out,
              'isError': false,
            };
          } else {
            throw StateError('Handler returned ${out.runtimeType}');
          }
          outcome = 'ok';
          return result(shaped);
        } on ToolRefusal catch (e) {
          outcome = 'refused';
          return toolError(e.message);
        }
      }

      if (method == 'resources/read') {
        name = params['uri'] is String ? params['uri'] as String : '';
        final ResourceHandler? handler =
            catalog.resources.where((r) => r.uri == name && allowed.contains(r.scope)).firstOrNull?.handler ??
            catalog.resourceTemplates.where((t) => allowed.contains(t.scope) && t.matches(name)).firstOrNull?.handler;
        if (handler == null || mcp['name'] != name) {
          outcome = 'denied';
          return error(-32602, 'Resource not found');
        }
        try {
          final contents = await _whileActive(context, () => handler(name, context));
          outcome = 'ok';
          return result({
            'contents': [contents.toJson(name)],
          });
        } on ToolRefusal catch (e) {
          outcome = 'refused';
          return error(-32602, e.message);
        }
      }

      outcome = 'invalid';
      return error(-32601, 'Method not found');
    } catch (_) {
      // Never send internal details (stack traces can contain user data) to the agent's provider (H3).
      outcome = 'error';
      return method == 'tools/call' ? toolError(_genericFailure) : error(-32603, _genericFailure);
    } finally {
      _running.remove(rid);
      onAudit?.call(
        AuditEvent(
          requestId: rid,
          grantId: grant.grantId,
          clientId: grant.clientId,
          method: method,
          name: name,
          outcome: outcome,
          duration: DateTime.now().difference(started),
        ),
      );
    }
  }

  Future<T> _whileActive<T>(CallContext context, FutureOr<T> Function() action) {
    if (context.isCancelled) return Future<T>.error(const _CallEnded());
    return Future.any([Future<T>.sync(action), context.whenCancelled.then<T>((_) => throw const _CallEnded())]).timeout(
      context.deadline.difference(DateTime.now()),
      onTimeout: () {
        context.cancel();
        throw const _CallEnded();
      },
    );
  }

  /// Marks a running call as cancelled (the handler sees [CallContext.isCancelled]).
  void cancel(String rid) => _running[rid]?.cancel();
}

class _CallEnded implements Exception {
  const _CallEnded();
}
