# Contributing

Thanks for helping. Doorbell is young; open an issue before large changes so we can agree on the design.

## Ground rules

- **Privacy first.** Never log, store or put in error messages any request/response content, tokens or
  user data. The gateway's log type has no field for content on purpose; keep it that way.
- **Specs before code.** Protocol or catalog changes start as a change to `spec/` and bump versions as
  described in `spec/versioning.md`.
- **Tests with every change.** TypeScript: Vitest. Dart: `package:test`. Behaviour across the tunnel gets
  an end-to-end test.
- **Synthetic data only** in tests, fixtures and examples.

## Commits and sign-off

- [Conventional Commits](https://www.conventionalcommits.org): `feat(gateway): …`, `fix(sdk-dart): …`,
  `docs(spec): …`.
- Sign off every commit (`git commit -s`) to certify the
  [Developer Certificate of Origin](https://developercertificate.org). The sign-off repeats your commit
  email; use your GitHub noreply address if you do not want a personal address in public history.

## Checks

```bash
npm ci && dart pub get
npm run format:check && npm run lint && npm run typecheck && npm test
dart format --set-exit-if-changed sdks/dart examples && dart analyze --fatal-infos sdks/dart/doorbell examples/echo_app examples/conformance_app
(cd sdks/dart/doorbell && dart test) && (cd examples/echo_app && dart test)
DART=$(which dart) npm run test:e2e
DART=$(which dart) npm run test:e2e:cloudflare
(cd sdks/dart/doorbell_flutter && flutter pub get && flutter analyze && flutter test)
(cd examples/flutter_notes_app && flutter pub get && flutter analyze && flutter test)
```

The Android plugin's Java unit tests run through the example's Gradle project after
`flutter build apk --debug`:
`(cd examples/flutter_notes_app/android && ./gradlew :doorbell_flutter:testDebugUnitTest)`.

If you change `examples/echo_app/lib/echo_catalog.dart`, regenerate the cross-language fixture with
`(cd examples/echo_app && dart run echo_app:fixture)`.

## Conduct

Be kind and constructive. Harassment of any kind is not tolerated; see
[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
