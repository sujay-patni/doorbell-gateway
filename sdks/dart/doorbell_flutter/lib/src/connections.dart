import 'package:doorbell/doorbell.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

/// Displays the gateway registration and the active, device-approved grants.
///
/// The host supplies current values and wires [onAcceptingChanged] and
/// [onRevoke] to its tunnel. Refresh [grants] after a pairing or revocation.
class DoorbellConnections extends StatefulWidget {
  const DoorbellConnections({
    super.key,
    required this.connectorUrl,
    required this.connected,
    required this.accepting,
    required this.grants,
    required this.scopes,
    required this.onAcceptingChanged,
    required this.onRevoke,
  });

  final Uri connectorUrl;
  final bool connected;
  final bool accepting;
  final Iterable<StoredGrant> grants;
  final Iterable<Scope> scopes;
  final ValueChanged<bool> onAcceptingChanged;
  final Future<void> Function(String grantId) onRevoke;

  @override
  State<DoorbellConnections> createState() => _DoorbellConnectionsState();
}

class _DoorbellConnectionsState extends State<DoorbellConnections> {
  final _revoking = <String>{};

  Future<void> _copyConnectorUrl() async {
    try {
      await Clipboard.setData(ClipboardData(text: widget.connectorUrl.toString()));
      if (mounted) _notify('Connector URL copied.');
    } on PlatformException {
      if (mounted) _notify('Could not copy the connector URL. Try again.');
    }
  }

  Future<void> _revoke(StoredGrant grant) async {
    if (_revoking.contains(grant.grantId)) return;
    setState(() => _revoking.add(grant.grantId));
    try {
      final confirmed = await showDialog<bool>(
        context: context,
        builder: (context) => AlertDialog(
          scrollable: true,
          title: const Text('Revoke connection?'),
          content: Text('${grant.clientName} will lose access through this connection.'),
          actions: [
            TextButton(onPressed: () => Navigator.of(context).pop(false), child: const Text('Cancel')),
            FilledButton(onPressed: () => Navigator.of(context).pop(true), child: const Text('Revoke')),
          ],
        ),
      );
      if (confirmed != true || !mounted) return;
      await widget.onRevoke(grant.grantId);
    } catch (_) {
      if (mounted) _notify('Could not revoke the connection. Try again.');
    } finally {
      if (mounted) setState(() => _revoking.remove(grant.grantId));
    }
  }

  void _notify(String message) => ScaffoldMessenger.maybeOf(context)?.showSnackBar(SnackBar(content: Text(message)));

  @override
  Widget build(BuildContext context) {
    final active = widget.grants.where((grant) => grant.isActive).toList();
    final scopeTitles = {for (final scope in widget.scopes) scope.id: scope.title};
    final status = widget.connected ? 'Gateway connected' : 'Gateway disconnected';
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      mainAxisSize: MainAxisSize.min,
      children: [
        ListTile(
          title: Text(status),
          subtitle: Text(widget.connectorUrl.toString()),
          trailing: IconButton(
            tooltip: 'Copy connector URL',
            icon: const Icon(Icons.copy),
            onPressed: _copyConnectorUrl,
          ),
        ),
        SwitchListTile(
          title: const Text('Accept new connection'),
          subtitle: const Text('Closes after one approval or 10 minutes.'),
          value: widget.accepting,
          onChanged: widget.connected || widget.accepting ? widget.onAcceptingChanged : null,
        ),
        const Divider(),
        ListTile(title: Text('Connections', style: Theme.of(context).textTheme.titleMedium)),
        if (active.isEmpty) const ListTile(title: Text('No connections yet.')),
        for (final grant in active)
          ListTile(
            title: Text(grant.clientName),
            subtitle: Text([for (final scope in grant.scopes) scopeTitles[scope] ?? scope].join(', ')),
            trailing: IconButton(
              tooltip: 'Revoke connection for ${grant.clientName}',
              icon: const Icon(Icons.link_off),
              onPressed: _revoking.contains(grant.grantId) ? null : () => _revoke(grant),
            ),
          ),
      ],
    );
  }
}
