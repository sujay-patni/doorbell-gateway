# Versioning

Three things are versioned separately:

| What | Identifier | Changes when |
| --- | --- | --- |
| Tunnel protocol | `tunnel/1` (`"v": 1`, subprotocol `doorbell.tunnel.v1`) | A frame changes incompatibly. New optional fields and new frame types that peers may ignore do not bump it. |
| Catalog format | `catalogVersion: 1` | A field changes meaning or a required field is added. |
| Packages | semver per package (npm, pub.dev) | Normal semver. |

MCP: the gateway supports the current MCP revision (2026-07-28) and the previous ones still used by major
clients (2025-11-25, 2025-06-18, 2025-03-26 via the legacy `initialize` handshake). It drops a revision
no sooner than twelve months after the MCP project deprecates it.

A gateway supports the current and the previous tunnel version. An SDK speaks one tunnel version.
