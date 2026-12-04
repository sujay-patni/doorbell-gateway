# Security policy

## Reporting a vulnerability

Please **do not open a public issue.** Use GitHub's private vulnerability reporting for this repository
("Security" tab → "Report a vulnerability"). We aim to acknowledge reports within 3 working days and to
fix or mitigate within 90 days, coordinating disclosure with you.

## Supported versions

| Version | Supported |
| --- | --- |
| 0.x (pre-release) | Latest commit on `main` only |

## Scope notes

- Development tokens (`doorbell dev`, `--dev-tokens`) are for local development and are not a security
  boundary for internet-facing gateways; reports that depend on them being enabled in production are out
  of scope.
- The gateway sees request and response content in memory while forwarding. Reports showing that content
  is **stored or logged** are in scope and high priority.
- By default a public gateway accepts MCP requests from **any browser `Origin`**. This is a deliberate
  choice. Protection rests on OAuth bearer tokens, PKCE, audience-bound tokens, the absence of cookies and
  other ambient credentials, and approval on the phone. Reports that only show a foreign Origin being
  accepted are out of scope; reports that get access without a valid token are in scope. Self-hosters can
  restrict this with `--origin-policy allowlist`.
- In `--registration open` mode anyone can register installs, within the rate limits. That alone is
  expected. Reports that bypass the limits, register a key without holding it, or reach another install's
  data are in scope.
- Threat model: `docs/security/threat-model.md`. It records the security trade-offs decided so far;
  a fuller model will follow before 1.0.
