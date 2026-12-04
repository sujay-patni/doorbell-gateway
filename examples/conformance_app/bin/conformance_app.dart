import 'package:conformance_app/conformance_catalog.dart';
import 'package:doorbell/dev_cli.dart';

Future<void> main(List<String> argv) => runDevCli(argv, buildConformanceCatalog(), name: 'conformance_app');
