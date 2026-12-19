# Security Policy

## Supported Versions

Security fixes are provided for the latest published release of each `@reaatech/*` package in this repository. Upgrade to the current release before requesting support.

## Reporting a Vulnerability

Do not create public issues for security vulnerabilities. Use [GitHub private vulnerability reporting](https://github.com/reaatech/circuit-breaker-agents/security/advisories/new) or email rick@reaatech.com with the affected package/version, reproduction steps, impact, and available mitigations.

Maintainers will coordinate remediation, release, and advisory publication before disclosure. No bug bounty is currently offered.

## Supply Chain

- Packages are published from GitHub Actions through npm trusted publishing (OIDC). No long-lived npm tokens exist for this repository.
- CI-published versions carry npm provenance attestations; verify with `npm audit signatures`.
- CI runs `pnpm audit`, Trivy, and CodeQL on every change.

## Security Model

Circuit IDs are restricted to 256 characters containing letters, numbers, `_`, `:`, `.`, or `-` before they reach persistence keys or document paths. Persisted state is validated on read and write. Storage credentials remain in the caller-provided SDK clients and are never logged by the library. Leader-election fencing tokens remain monotonic across graceful handoffs.

Use least-privilege database credentials and TLS for remote stores. Applications remain responsible for authenticating the operations they wrap, authorizing tenant-specific circuit IDs, and enforcing outbound-request policy.
