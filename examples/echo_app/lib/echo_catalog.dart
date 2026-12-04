import 'package:doorbell/doorbell.dart';

/// Synthetic tools that exercise every path of the gateway and SDK. No real data.
DoorbellCatalog buildEchoCatalog() {
  final items = [
    for (var i = 1; i <= 120; i++) {'id': 'item-$i', 'label': 'Item $i'},
  ];
  final greeting = <String, String>{'text': 'hello'};

  return DoorbellCatalog(
    app: const AppInfo(
      id: 'dev.doorbell.echo',
      name: 'Echo',
      version: '0.1.0',
      instructions: 'Test app. Every value is synthetic.',
    ),
    scopes: const [
      Scope('echo:read', 'Read echo data', 'Call the read-only echo tools.'),
      Scope('echo:write', 'Change the greeting', 'Change the stored greeting.', implies: ['echo:read']),
    ],
    tools: [
      ToolSpec(
        name: 'echo_text',
        title: 'Echo text',
        description: 'Returns the text it was given.',
        scope: 'echo:read',
        inputSchema: const {
          'type': 'object',
          'properties': {
            'text': {'type': 'string', 'maxLength': 1000},
          },
          'required': ['text'],
          'additionalProperties': false,
        },
        outputSchema: const {
          'type': 'object',
          'properties': {
            'text': {'type': 'string'},
          },
          'required': ['text'],
        },
        annotations: const ToolAnnotations.read(),
        handler: (args, _) async => {'text': args['text']},
      ),
      ToolSpec(
        name: 'add',
        title: 'Add two integers',
        description: 'Returns a + b.',
        scope: 'echo:read',
        inputSchema: const {
          'type': 'object',
          'properties': {
            'a': {'type': 'integer'},
            'b': {'type': 'integer'},
          },
          'required': ['a', 'b'],
          'additionalProperties': false,
        },
        outputSchema: const {
          'type': 'object',
          'properties': {
            'sum': {'type': 'integer'},
          },
        },
        annotations: const ToolAnnotations.read(),
        handler: (args, _) async => {'sum': (args['a'] as num).toInt() + (args['b'] as num).toInt()},
      ),
      ToolSpec(
        name: 'list_items',
        title: 'List items',
        description: 'Pages through 120 synthetic items. limit 1–50, offset ≥ 0.',
        scope: 'echo:read',
        maxPageSize: 50,
        inputSchema: const {
          'type': 'object',
          'properties': {
            'limit': {'type': 'integer', 'minimum': 1, 'maximum': 50},
            'offset': {'type': 'integer', 'minimum': 0},
          },
          'additionalProperties': false,
        },
        outputSchema: const {
          'type': 'object',
          'properties': {
            'items': {'type': 'array'},
            'nextOffset': {
              'type': ['integer', 'null'],
            },
          },
        },
        annotations: const ToolAnnotations.read(),
        handler: (args, _) async {
          final limit = (args['limit'] as num?)?.toInt() ?? 20;
          final offset = (args['offset'] as num?)?.toInt() ?? 0;
          final end = (offset + limit).clamp(0, items.length);
          return {
            'items': offset >= items.length ? <Object>[] : items.sublist(offset, end),
            'nextOffset': end < items.length ? end : null,
          };
        },
      ),
      ToolSpec(
        name: 'slow',
        title: 'Wait',
        description: 'Waits ms milliseconds (≤ 60000), then answers. For timeout tests.',
        scope: 'echo:read',
        inputSchema: const {
          'type': 'object',
          'properties': {
            'ms': {'type': 'integer', 'minimum': 0, 'maximum': 60000},
          },
          'required': ['ms'],
        },
        outputSchema: const {
          'type': 'object',
          'properties': {
            'waitedMs': {'type': 'integer'},
          },
        },
        annotations: const ToolAnnotations.read(),
        handler: (args, ctx) async {
          final ms = (args['ms'] as num).toInt();
          await Future<void>.delayed(Duration(milliseconds: ms));
          return {'waitedMs': ms};
        },
      ),
      ToolSpec(
        name: 'refuse',
        title: 'Refuse',
        description: 'Always refuses with the given reason.',
        scope: 'echo:read',
        inputSchema: const {
          'type': 'object',
          'properties': {
            'reason': {'type': 'string', 'maxLength': 200},
          },
        },
        outputSchema: const {'type': 'object'},
        annotations: const ToolAnnotations.read(),
        handler: (args, _) async => throw ToolRefusal(args['reason'] as String? ?? 'Refused'),
      ),
      ToolSpec(
        name: 'crash',
        title: 'Crash',
        description: 'Throws an internal error. The agent must only see a generic message.',
        scope: 'echo:read',
        inputSchema: const {'type': 'object'},
        outputSchema: const {'type': 'object'},
        annotations: const ToolAnnotations.read(),
        handler: (_, _) async => throw StateError('internal detail that must not leave the device'),
      ),
      ToolSpec(
        name: 'set_greeting',
        title: 'Set greeting',
        description: 'Changes the greeting returned by the echo://greeting resource.',
        scope: 'echo:write',
        inputSchema: const {
          'type': 'object',
          'properties': {
            'text': {'type': 'string', 'minLength': 1, 'maxLength': 100},
          },
          'required': ['text'],
        },
        outputSchema: const {
          'type': 'object',
          'properties': {
            'text': {'type': 'string'},
          },
        },
        annotations: const ToolAnnotations(readOnly: false, idempotent: true),
        handler: (args, _) async {
          greeting['text'] = args['text'] as String;
          return {'text': greeting['text']};
        },
      ),
    ],
    resources: [
      ResourceSpec(
        uri: 'echo://greeting',
        name: 'greeting',
        title: 'Greeting',
        mimeType: 'application/json',
        scope: 'echo:read',
        handler: (_, _) async => ResourceContents.json(greeting),
      ),
    ],
    resourceTemplates: [
      ResourceTemplateSpec(
        uriTemplate: 'echo://item/{id}',
        name: 'item',
        title: 'One item',
        mimeType: 'application/json',
        scope: 'echo:read',
        handler: (uri, _) async {
          final id = uri.substring('echo://item/'.length);
          final item = items.where((i) => i['id'] == id).firstOrNull;
          if (item == null) throw const ToolRefusal('No such item');
          return ResourceContents.json(item);
        },
      ),
    ],
  );
}
