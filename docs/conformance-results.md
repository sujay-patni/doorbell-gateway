# Official MCP conformance suite — results

How: `npm run conformance:official` starts a dev gateway, registers and starts `examples/conformance_app`
(Dart, fixture tools with the names the suite calls), and runs the official runner against the connector
URL through `conformance/src/auth-proxy.ts` (test-only; adds the development token and passes Host and
Origin through unchanged). Run of 18 Nov 2026.

## Published runner (`@modelcontextprotocol/conformance@0.1.16`, 2025-era scenarios) — in CI

15 scenarios pass, including every tool-content, resource, template, `json-schema-2020-12` (4/4 checks,
run with `--scenario`) and `dns-rebinding-protection` (2/2) scenario. The 15 others are listed with their
reasons in [`conformance/official/expected-failures.yml`](../conformance/official/expected-failures.yml);
with that baseline the run exits 0.

## Runner built from source (`modelcontextprotocol/conformance` main @ `96a6f94`), `--spec-version 2026-07-28 --suite all` — manual

105 checks pass, 27 fail. None of the failures is a protocol error in what the gateway implements:

| Failing | Why |
| --- | --- |
| `server-stateless`: 4 of 25 checks | "Not testable": the suite's diagnostic tools (`test_missing_capability`, `test_streaming_elicitation`, `test_logging_tool`) need client-capability, elicitation and logging features that catalog v1 does not have. The other 21 stateless checks pass. |
| `caching`: 1 of 8 checks | `prompts/list` caching hints: prompts are not in catalog v1. |
| `http-custom-header-server-validation`: 5 checks | No tool uses `x-mcp-header` (SEP-2243). The gateway does not validate `Mcp-Param-*` headers yet, so the catalog check now **rejects** `x-mcp-header`. Follow-up. |
| `input-required-result-*` (10 scenarios) | MRTR is not in tunnel/1 v1 (planned with on-device approvals, M6). |
| prompts (5), completion, progress | Not in catalog v1. |

To repeat: build the runner (`git clone … && npm ci && npm run build`), then
`npm run conformance:official -- --runner "node <clone>/dist/index.js" -- --spec-version 2026-07-28 --suite all`.
