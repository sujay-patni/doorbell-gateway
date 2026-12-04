import 'dart:convert';
import 'dart:typed_data';

import 'package:doorbell/doorbell.dart';

/// Fixture tools and resources with the exact names the official MCP conformance suite
/// (`@modelcontextprotocol/conformance`, server scenarios) calls, served through a Doorbell gateway.
/// Synthetic content only.
DoorbellCatalog buildConformanceCatalog() {
  const noArgs = {'type': 'object', 'properties': <String, Object?>{}, 'additionalProperties': false};
  const read = ToolAnnotations.read();

  ToolSpec contentTool(String name, String description, Future<ToolResult> Function() build) => ToolSpec(
    name: name,
    description: description,
    scope: 'test:read',
    inputSchema: noArgs,
    annotations: read,
    handler: (_, _) => build(),
  );

  return DoorbellCatalog(
    app: const AppInfo(
      id: 'dev.doorbell.conformance',
      name: 'Conformance fixtures',
      version: '0.1.0',
      instructions: 'Fixture server for the MCP conformance suite. Every value is synthetic.',
    ),
    scopes: const [Scope('test:read', 'Read fixtures', 'Call the conformance fixture tools and resources.')],
    tools: [
      contentTool(
        'test_simple_text',
        'Returns a fixed text block.',
        () async => ToolResult([ToolContent.text('This is a simple text response for testing.')]),
      ),
      contentTool(
        'test_image_content',
        'Returns a 1×1 PNG image.',
        () async => ToolResult([ToolContent.image(redPixelPng, mimeType: 'image/png')]),
      ),
      contentTool(
        'test_audio_content',
        'Returns a short silent WAV clip.',
        () async => ToolResult([ToolContent.audio(silentWav(), mimeType: 'audio/wav')]),
      ),
      contentTool(
        'test_embedded_resource',
        'Returns an embedded text resource.',
        () async => ToolResult([
          ToolContent.resource(
            'test://embedded-resource',
            const ResourceContents.text('This is an embedded resource content.', mimeType: 'text/plain'),
          ),
        ]),
      ),
      contentTool(
        'test_multiple_content_types',
        'Returns text, an image and an embedded JSON resource.',
        () async => ToolResult([
          ToolContent.text('Multiple content types test:'),
          ToolContent.image(redPixelPng, mimeType: 'image/png'),
          ToolContent.resource('test://mixed-content-resource', ResourceContents.json({'test': 'data', 'value': 123})),
        ]),
      ),
      ToolSpec(
        name: 'test_error_handling',
        description: 'Always fails with a tool error.',
        scope: 'test:read',
        inputSchema: noArgs,
        annotations: read,
        handler: (_, _) async => throw const ToolRefusal('This tool intentionally returns an error for testing'),
      ),
      ToolSpec(
        name: 'json_schema_2020_12_tool',
        description: 'Accepts contact details described with JSON Schema 2020-12 features.',
        scope: 'test:read',
        inputSchema: jsonSchema202012Fixture,
        annotations: read,
        handler: (args, _) async => ToolResult([ToolContent.text('Received ${args.keys.length} field(s).')]),
      ),
    ],
    resources: [
      ResourceSpec(
        uri: 'test://static-text',
        name: 'static-text',
        title: 'Static text',
        mimeType: 'text/plain',
        scope: 'test:read',
        handler: (_, _) async =>
            const ResourceContents.text('This is the content of the static text resource.', mimeType: 'text/plain'),
      ),
      ResourceSpec(
        uri: 'test://static-binary',
        name: 'static-binary',
        title: 'Static binary',
        mimeType: 'image/png',
        scope: 'test:read',
        handler: (_, _) async => ResourceContents.blob(redPixelPng, mimeType: 'image/png'),
      ),
    ],
    resourceTemplates: [
      ResourceTemplateSpec(
        uriTemplate: 'test://template/{id}/data',
        name: 'template-data',
        title: 'Template data',
        mimeType: 'application/json',
        scope: 'test:read',
        handler: (uri, _) async {
          final id = RegExp(r'^test://template/([^/]+)/data$').firstMatch(uri)![1]!;
          return ResourceContents.json({'id': id, 'templateTest': true, 'data': 'Data for ID: $id'});
        },
      ),
    ],
  );
}

/// The suite's JSON Schema 2020-12 fixture (scenario `json-schema-2020-12`).
const jsonSchema202012Fixture = <String, Object?>{
  r'$schema': 'https://json-schema.org/draft/2020-12/schema',
  'type': 'object',
  r'$defs': {
    'address': {
      r'$anchor': 'addressDef',
      'type': 'object',
      'properties': {
        'street': {'type': 'string'},
        'city': {'type': 'string'},
      },
    },
  },
  'properties': {
    'name': {'type': 'string'},
    'address': {r'$ref': r'#/$defs/address'},
    'contactMethod': {
      'type': 'string',
      'enum': ['phone', 'email'],
    },
    'phone': {'type': 'string'},
    'email': {'type': 'string'},
  },
  'allOf': [
    {
      'anyOf': [
        {
          'required': ['phone'],
        },
        {
          'required': ['email'],
        },
      ],
    },
  ],
  'if': {
    'properties': {
      'contactMethod': {'const': 'phone'},
    },
    'required': ['contactMethod'],
  },
  'then': {
    'required': ['phone'],
  },
  'else': {
    'required': ['email'],
  },
  'additionalProperties': false,
};

/// A valid 1×1 red PNG.
final Uint8List redPixelPng = base64.decode(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==',
);

/// 0.01 s of 8 kHz, 8-bit mono silence as a WAV file.
Uint8List silentWav() {
  const samples = 80;
  final b = BytesBuilder();
  void u32(int v) => b.add([v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >> 24) & 0xff]);
  void u16(int v) => b.add([v & 0xff, (v >> 8) & 0xff]);
  b.add(ascii.encode('RIFF'));
  u32(36 + samples);
  b.add(ascii.encode('WAVEfmt '));
  u32(16);
  u16(1); // PCM
  u16(1); // mono
  u32(8000);
  u32(8000);
  u16(1);
  u16(8);
  b.add(ascii.encode('data'));
  u32(samples);
  b.add(List.filled(samples, 128));
  return b.toBytes();
}
