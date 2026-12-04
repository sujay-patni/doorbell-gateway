# Doorbell App Contract — version 1

What an app author implements. The SDK turns it into MCP; the conformance suite checks it.
Machine-readable catalog definition: [`catalog.schema.json`](catalog.schema.json).

## Catalog rules

The catalog MUST validate against `catalog.schema.json` and also:

1. **C1** Tool names are unique; resource URIs are unique.
2. **C2** Every `scope` on a tool, resource or template, and every `implies` entry, names a declared scope.
3. **C3** Every tool has an `inputSchema` of `"type": "object"`. A tool that returns structured data has an
   `outputSchema` of `"type": "object"` and always returns `structuredContent` matching it (MCP requires this).
   A tool that returns only content blocks (images, audio, embedded resources) may omit `outputSchema`; the
   conformance check reports that as a warning. Input schemas MUST NOT use `x-mcp-header` (SEP-2243) in v1:
   the gateway does not yet validate `Mcp-Param-*` headers, so such catalogs are rejected.
4. **C4** `annotations` states all four hints. A tool with `readOnlyHint: true` MUST have
   `destructiveHint: false`.
5. **C5** A read-only tool whose output is a list (its `outputSchema` has an array property) declares
   `paging.maxPageSize`, and its `inputSchema` has a bounded `limit` property
   (`maximum` ≤ `maxPageSize`).
6. **C6** A tool with `readOnlyHint: false` declares `approval` (`"none"` is allowed but reported as a
   warning; M6 adds `"onDevice"`).
7. **C7** The canonical JSON (RFC 8785) of the catalog is at most 512 KiB.
8. **C8** Descriptions and instructions describe behaviour; they MUST NOT contain data from the user.

The catalog hash is `sha256:` + hex SHA-256 of its RFC 8785 canonical form.

## Handler rules

1. **H1** A handler receives the arguments and a `CallContext` (`grantId`, `clientId`, `clientName`,
   `scopes`, request id). It never receives tokens.
2. **H2** The SDK validates arguments against `inputSchema` before the handler runs; the handler may
   validate further.
3. **H3** A handler refuses by throwing `ToolRefusal(message)`; the agent sees `isError: true` with that
   message. Any other exception becomes a generic message; stack traces and internal details never leave
   the device.
4. **H4** A handler returns either JSON matching `outputSchema` (the SDK sends it as `structuredContent` and as
   one `text` block with the same JSON) or explicit content blocks (`ToolResult` in the Dart SDK).
5. **H5** Returned text is data. Apps MUST NOT put instructions to the agent inside data fields.
6. **H6** List tools are paged and bounded; they never return unbounded collections.
7. **H7** Write tools follow their approval policy; the SDK enforces it, not the handler (M6).

## Conformance

`doorbell-conformance check <catalog.json>` checks C1–C7. `doorbell-conformance run --url <connector URL>
--token <devToken>` drives a running app through a gateway and checks H2–H4 and H6 where they can be
observed. It calls read-only tools only; write tools are never invoked.
