import 'dart:convert';

import 'package:crypto/crypto.dart';

import 'context.dart';
import 'jcs.dart';

/// Handles one tool call; throws [ToolRefusal] to refuse.
///
/// Return either a `Map<String, Object?>` (structured JSON matching the tool's `outputSchema`; the SDK also
/// sends it as one text block) or a [ToolResult] with explicit content blocks (images, audio, resources).
typedef ToolHandler = Future<Object> Function(Map<String, Object?> arguments, CallContext context);

/// One MCP content block of a tool result.
class ToolContent {
  const ToolContent._(this._json);

  factory ToolContent.text(String text) => ToolContent._({'type': 'text', 'text': text});

  factory ToolContent.image(List<int> bytes, {required String mimeType}) =>
      ToolContent._({'type': 'image', 'data': base64.encode(bytes), 'mimeType': mimeType});

  factory ToolContent.audio(List<int> bytes, {required String mimeType}) =>
      ToolContent._({'type': 'audio', 'data': base64.encode(bytes), 'mimeType': mimeType});

  /// An embedded resource (text or binary).
  factory ToolContent.resource(String uri, ResourceContents contents) =>
      ToolContent._({'type': 'resource', 'resource': contents.toJson(uri)});

  final Map<String, Object?> _json;

  Map<String, Object?> toJson() => _json;
}

/// A tool result with explicit content. [structured] is required when the tool declares an `outputSchema`.
class ToolResult {
  const ToolResult(this.content, {this.structured});

  final List<ToolContent> content;
  final Map<String, Object?>? structured;

  Map<String, Object?> toJson() => {
    'content': [for (final c in content) c.toJson()],
    'structuredContent': ?structured,
    'isError': false,
  };
}

/// Reads one resource. [uri] is the requested URI (for templates, the expanded one).
typedef ResourceHandler = Future<ResourceContents> Function(String uri, CallContext context);

class AppInfo {
  const AppInfo({
    required this.id,
    required this.name,
    required this.version,
    this.title,
    this.instructions,
    this.websiteUrl,
    this.iconUrl,
  });

  /// Reverse-DNS identifier, for example `org.example.notes`.
  final String id;
  final String name;
  final String version;
  final String? title;

  /// Plain-text guidance shown to agents (at most 4 KB).
  final String? instructions;
  final String? websiteUrl;
  final String? iconUrl;

  Map<String, Object?> toJson() => {
    'id': id,
    'name': name,
    'version': version,
    'title': ?title,
    'instructions': ?instructions,
    'websiteUrl': ?websiteUrl,
    'iconUrl': ?iconUrl,
  };
}

class Scope {
  const Scope(this.id, this.title, this.description, {this.implies = const []});

  /// `prefix:name`, for example `notes:read`.
  final String id;
  final String title;
  final String description;
  final List<String> implies;

  Map<String, Object?> toJson() => {
    'id': id,
    'title': title,
    'description': description,
    if (implies.isNotEmpty) 'implies': implies,
  };
}

class ToolAnnotations {
  const ToolAnnotations({
    required this.readOnly,
    this.destructive = false,
    this.idempotent = false,
    this.openWorld = false,
  });

  /// A read-only tool: never changes app data.
  const ToolAnnotations.read() : readOnly = true, destructive = false, idempotent = true, openWorld = false;

  final bool readOnly;
  final bool destructive;
  final bool idempotent;
  final bool openWorld;

  Map<String, Object?> toJson() => {
    'readOnlyHint': readOnly,
    'destructiveHint': destructive,
    'idempotentHint': idempotent,
    'openWorldHint': openWorld,
  };
}

enum Approval { none, onDevice }

class ToolSpec {
  const ToolSpec({
    required this.name,
    required this.description,
    required this.scope,
    required this.inputSchema,
    required this.annotations,
    required this.handler,
    this.outputSchema,
    this.title,
    this.approval = Approval.none,
    this.maxPageSize,
  });

  final String name;
  final String? title;
  final String description;
  final String scope;

  /// JSON Schema (2020-12) of the arguments; `"type": "object"`.
  final Map<String, Object?> inputSchema;

  /// JSON Schema of the structured result; `"type": "object"`. Omit only for tools that return content
  /// blocks ([ToolResult]) without structured data.
  final Map<String, Object?>? outputSchema;
  final ToolAnnotations annotations;
  final Approval approval;

  /// Required for list tools (App Contract C5).
  final int? maxPageSize;
  final ToolHandler handler;

  Map<String, Object?> toJson() => {
    'name': name,
    'title': ?title,
    'description': description,
    'scope': scope,
    'inputSchema': inputSchema,
    'outputSchema': ?outputSchema,
    'annotations': annotations.toJson(),
    if (approval != Approval.none || !annotations.readOnly) 'approval': approval.name,
    if (maxPageSize != null) 'paging': {'maxPageSize': maxPageSize},
  };
}

class ResourceContents {
  const ResourceContents.text(String this.text, {this.mimeType = 'text/plain'}) : blob = null;
  ResourceContents.json(Object? value) : text = jsonEncode(value), blob = null, mimeType = 'application/json';
  const ResourceContents.blob(List<int> this.blob, {required this.mimeType}) : text = null;

  final String? text;
  final List<int>? blob;
  final String mimeType;

  Map<String, Object?> toJson(String uri) => {
    'uri': uri,
    'mimeType': mimeType,
    if (blob != null) 'blob': base64.encode(blob!) else 'text': text ?? '',
  };
}

class ResourceSpec {
  const ResourceSpec({
    required this.uri,
    required this.name,
    required this.scope,
    required this.handler,
    this.title,
    this.description,
    this.mimeType,
  });

  final String uri;
  final String name;
  final String scope;
  final String? title;
  final String? description;
  final String? mimeType;
  final ResourceHandler handler;

  Map<String, Object?> toJson() => {
    'uri': uri,
    'name': name,
    'title': ?title,
    'description': ?description,
    'mimeType': ?mimeType,
    'scope': scope,
  };
}

class ResourceTemplateSpec {
  const ResourceTemplateSpec({
    required this.uriTemplate,
    required this.name,
    required this.scope,
    required this.handler,
    this.title,
    this.description,
    this.mimeType,
  });

  /// RFC 6570 level 1, for example `notes://note/{id}`.
  final String uriTemplate;
  final String name;
  final String scope;
  final String? title;
  final String? description;
  final String? mimeType;
  final ResourceHandler handler;

  bool matches(String uri) {
    final pattern = uriTemplate.splitMapJoin(
      RegExp(r'\{[^}]+\}'),
      onMatch: (_) => '[^/?#]+',
      onNonMatch: RegExp.escape,
    );
    return RegExp('^$pattern\$').hasMatch(uri);
  }

  Map<String, Object?> toJson() => {
    'uriTemplate': uriTemplate,
    'name': name,
    'title': ?title,
    'description': ?description,
    'mimeType': ?mimeType,
    'scope': scope,
  };
}

/// What an app offers to agents (App Contract v1). Build it once at startup.
class DoorbellCatalog {
  DoorbellCatalog({
    required this.app,
    required this.scopes,
    required this.tools,
    this.resources = const [],
    this.resourceTemplates = const [],
    this.discoverTtl = const Duration(hours: 1),
    this.listTtl = const Duration(minutes: 5),
  }) {
    final names = <String>{};
    for (final t in tools) {
      if (!names.add(t.name)) throw ArgumentError('Duplicate tool name: ${t.name}');
    }
  }

  final AppInfo app;
  final List<Scope> scopes;
  final List<ToolSpec> tools;
  final List<ResourceSpec> resources;
  final List<ResourceTemplateSpec> resourceTemplates;
  final Duration discoverTtl;
  final Duration listTtl;

  Map<String, Object?> toJson() => {
    'catalogVersion': 1,
    'app': app.toJson(),
    'scopes': [for (final s in scopes) s.toJson()],
    'tools': [for (final t in tools) t.toJson()],
    if (resources.isNotEmpty) 'resources': [for (final r in resources) r.toJson()],
    if (resourceTemplates.isNotEmpty) 'resourceTemplates': [for (final r in resourceTemplates) r.toJson()],
    'cache': {'discoverTtlMs': discoverTtl.inMilliseconds, 'listTtlMs': listTtl.inMilliseconds},
  };

  /// `sha256:<hex>` of the RFC 8785 canonical JSON; the gateway uses it to know whether its cache is current.
  String get hash => 'sha256:${sha256.convert(utf8.encode(canonicalJson(toJson())))}';

  /// All scopes [granted] covers, following `implies`. `*` (development tokens) covers every scope.
  Set<String> expand(Iterable<String> granted) {
    if (granted.contains('*')) return {for (final s in scopes) s.id};
    final byId = {for (final s in scopes) s.id: s};
    final out = <String>{};
    final stack = [...granted];
    while (stack.isNotEmpty) {
      final id = stack.removeLast();
      if (!out.add(id)) continue;
      stack.addAll(byId[id]?.implies ?? const []);
    }
    return out;
  }
}
