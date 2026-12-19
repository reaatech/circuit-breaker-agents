# @reaatech/circuit-breaker-core

## 0.2.0

### Minor Changes

- [#87](https://github.com/reaatech/circuit-breaker-agents/pull/87) [`0055962`](https://github.com/reaatech/circuit-breaker-agents/commit/00559623971270e05b12ce2f5852bf97e56d7df3) Thanks [@reaatech](https://github.com/reaatech)! - Modernize the runtime, dependencies, CI, and tokenless release pipeline.

  Fix circuit-isolation, reset, timeout, gradual-recovery, and persistence-versioning behavior. Validate circuit IDs and configuration, preserve monotonic leader fencing tokens, repair Redis state writes, paginate DynamoDB scans, prevent stale in-memory state exposure, and export DynamoDB from the root package. Add packed ESM/CJS/type verification and require Node.js 22.18 or newer.

## 0.1.1

### Patch Changes

- [`5b9a9aa`](https://github.com/reaatech/circuit-breaker-agents/commit/5b9a9aab03e3a6a38710590f0e01950c52b55912) Thanks [@reaatech](https://github.com/reaatech)! - - **@reaatech/circuit-breaker-core** (patch): Fixes two public-API bugs (closes [#30](https://github.com/reaatech/circuit-breaker-agents/issues/30)): the `failureStrategy` option in CircuitBreakerConfig was silently ignored in favor of an auto-created ErrorThresholdStrategy, and ErrorThresholdStrategy would silently accept an options object as its `threshold`. Both now behave correctly with a helpful TypeError for the common misuse.
