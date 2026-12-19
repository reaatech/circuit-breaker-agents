---
'@reaatech/circuit-breaker-agents': minor
'@reaatech/circuit-breaker-core': minor
'@reaatech/circuit-breaker-persistence': minor
---

Modernize the runtime, dependencies, CI, and tokenless release pipeline.

Fix circuit-isolation, reset, timeout, gradual-recovery, and persistence-versioning behavior. Validate circuit IDs and configuration, preserve monotonic leader fencing tokens, repair Redis state writes, paginate DynamoDB scans, prevent stale in-memory state exposure, and export DynamoDB from the root package. Add packed ESM/CJS/type verification and require Node.js 22.18 or newer.
