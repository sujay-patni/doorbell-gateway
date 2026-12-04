import 'dart:async';

import 'package:doorbell/doorbell.dart';
import 'package:flutter/material.dart';

/// Asks the user to compare a browser code and choose which permissions to
/// grant. Supply an [authenticate] callback that requires device biometrics.
/// Cancelled, expired and unauthenticated requests are rejected.
Future<PairDecision> showDoorbellPairingDialog(
  BuildContext context, {
  required PairRequest request,
  required Iterable<Scope> scopes,
  required Future<bool> Function() authenticate,
}) async {
  if (!context.mounted || !request.expiresAt.isAfter(DateTime.now())) {
    return const PairDecision.reject();
  }

  final available = {for (final scope in scopes) scope.id: scope};
  final requested = [for (final id in request.scopes.toSet()) ?available[id]];
  if (requested.isEmpty) return const PairDecision.reject();

  return await showDialog<PairDecision>(
        context: context,
        builder: (context) => _PairingDialog(request: request, scopes: requested, authenticate: authenticate),
      ) ??
      const PairDecision.reject();
}

class _PairingDialog extends StatefulWidget {
  const _PairingDialog({required this.request, required this.scopes, required this.authenticate});

  final PairRequest request;
  final List<Scope> scopes;
  final Future<bool> Function() authenticate;

  @override
  State<_PairingDialog> createState() => _PairingDialogState();
}

class _PairingDialogState extends State<_PairingDialog> {
  final _selected = <String>{};
  late final Timer _expiry;
  bool _authenticating = false;
  bool _authenticationFailed = false;

  @override
  void initState() {
    super.initState();
    _expiry = Timer(widget.request.expiresAt.difference(DateTime.now()), () {
      final route = ModalRoute.of<PairDecision>(context);
      if (route != null && route.isActive) {
        Navigator.of(context).removeRoute(route, const PairDecision.reject());
      }
    });
  }

  @override
  void dispose() {
    _expiry.cancel();
    super.dispose();
  }

  Future<void> _approve() async {
    if (_authenticating || _selected.isEmpty) return;
    setState(() {
      _authenticating = true;
      _authenticationFailed = false;
    });

    var authenticated = false;
    try {
      authenticated = await widget.authenticate();
    } catch (_) {
      // The host may throw when authentication is unavailable or interrupted.
    }
    if (!mounted || ModalRoute.of(context)?.isCurrent != true) return;
    if (!widget.request.expiresAt.isAfter(DateTime.now())) {
      Navigator.of(context).pop(const PairDecision.reject());
    } else if (authenticated) {
      Navigator.of(context).pop(PairDecision.approve(List.unmodifiable(_selected)));
    } else {
      setState(() {
        _authenticating = false;
        _authenticationFailed = true;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final clientId = Uri.tryParse(widget.request.clientId);
    final identity = widget.request.registration == 'cimd' && clientId != null && clientId.host.isNotEmpty
        ? clientId.host
        : 'Unverified client name';

    return AlertDialog(
      scrollable: true,
      title: const Text('New connection'),
      content: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisSize: MainAxisSize.min,
        children: [
          Text(widget.request.clientName, style: theme.textTheme.titleMedium),
          Text(identity, style: theme.textTheme.bodyMedium),
          const SizedBox(height: 20),
          const Text('Make sure this code matches the one in your browser.'),
          const SizedBox(height: 4),
          SelectableText(widget.request.code, style: theme.textTheme.headlineMedium),
          const SizedBox(height: 16),
          Text('Choose what this connection can access', style: theme.textTheme.titleSmall),
          for (final scope in widget.scopes)
            CheckboxListTile(
              contentPadding: EdgeInsets.zero,
              controlAffinity: ListTileControlAffinity.leading,
              value: _selected.contains(scope.id),
              title: Text(scope.title),
              subtitle: Text(scope.description),
              onChanged: _authenticating
                  ? null
                  : (checked) => setState(() {
                      if (checked == true) {
                        _selected.add(scope.id);
                      } else {
                        _selected.remove(scope.id);
                      }
                    }),
            ),
          if (_authenticationFailed)
            Semantics(
              liveRegion: true,
              child: Text(
                'Biometric verification did not complete. Try again or reject.',
                style: TextStyle(color: theme.colorScheme.error),
              ),
            ),
        ],
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.of(context).pop(const PairDecision.reject()),
          child: const Text('Reject'),
        ),
        FilledButton(
          onPressed: _selected.isEmpty || _authenticating ? null : _approve,
          child: Text(_authenticating ? 'Verifying…' : 'Approve'),
        ),
      ],
    );
  }
}
