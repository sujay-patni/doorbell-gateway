import 'package:doorbell/dev_cli.dart';
import 'package:echo_app/echo_catalog.dart';

Future<void> main(List<String> argv) => runDevCli(argv, buildEchoCatalog(), name: 'echo_app');
