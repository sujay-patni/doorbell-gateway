import 'package:doorbell/doorbell.dart';

const notes = <({String title, String text})>[
  (title: 'Saturday market', text: 'Pick up basil, lemons, and sourdough.'),
  (title: 'Garden log', text: 'The first two tomato seedlings have sprouted.'),
];

const _pageSize = 20;

final notesCatalog = DoorbellCatalog(
  app: const AppInfo(
    id: 'dev.doorbell.example.notes',
    name: 'Doorbell Notes',
    version: '0.1.0',
    instructions: 'A read-only Doorbell example with synthetic notes.',
  ),
  scopes: const [Scope('notes:read', 'Read notes', 'List your sample notes and read their text.')],
  tools: [
    ToolSpec(
      name: 'list_notes',
      title: 'List notes',
      description: 'Lists sample notes and their text.',
      scope: 'notes:read',
      annotations: const ToolAnnotations.read(),
      maxPageSize: _pageSize,
      inputSchema: const {
        'type': 'object',
        'additionalProperties': false,
        'properties': {
          'limit': {'type': 'integer', 'minimum': 1, 'maximum': _pageSize},
          'offset': {'type': 'integer', 'minimum': 0},
        },
      },
      outputSchema: const {
        'type': 'object',
        'required': ['notes'],
        'properties': {
          'nextOffset': {'type': 'integer'},
          'notes': {
            'type': 'array',
            'items': {
              'type': 'object',
              'required': ['title', 'text'],
              'properties': {
                'title': {'type': 'string'},
                'text': {'type': 'string'},
              },
            },
          },
        },
      },
      handler: (args, _) async {
        final offset = ((args['offset'] as num?)?.toInt() ?? 0).clamp(0, notes.length);
        final limit = (args['limit'] as num?)?.toInt() ?? _pageSize;
        final end = (offset + limit).clamp(offset, notes.length);
        return {
          'notes': [
            for (final note in notes.sublist(offset, end)) {'title': note.title, 'text': note.text},
          ],
          if (end < notes.length) 'nextOffset': end,
        };
      },
    ),
  ],
);
