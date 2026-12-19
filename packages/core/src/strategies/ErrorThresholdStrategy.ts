import type { CircuitBreakerStats, ResultMetadata } from '../types/circuit.js';
import type { TripStrategy } from './TripStrategy.js';

type Failure = { time: number };

export class ErrorThresholdStrategy implements TripStrategy {
  readonly name = 'errorThreshold';
  private readonly failures = new Map<string, Failure[]>();

  constructor(
    private readonly threshold: number,
    private readonly windowMs: number = 60000,
    failures: Failure[] = [],
  ) {
    if (!Number.isInteger(threshold) || threshold < 1) {
      throw new RangeError('ErrorThresholdStrategy: threshold must be a positive integer.');
    }
    if (!Number.isFinite(windowMs) || windowMs <= 0) {
      throw new RangeError('ErrorThresholdStrategy: windowMs must be greater than zero.');
    }
    this.failures.set('', failures);
  }

  shouldTrip(circuitId = ''): boolean {
    const failures = this.pruneOldFailures(circuitId);
    return failures.length >= this.threshold;
  }

  recordResult(state: CircuitBreakerStats, metadata: ResultMetadata): void {
    if (metadata.error !== true) return;
    const circuitId = state.circuit_id ?? '';
    const failures = this.failures.get(circuitId) ?? [];
    failures.push({ time: Date.now() });
    this.failures.set(circuitId, failures);
  }

  reset(circuitId?: string): void {
    if (circuitId === undefined) this.failures.clear();
    else this.failures.delete(circuitId);
  }

  private pruneOldFailures(circuitId: string): Failure[] {
    const failures = this.failures.get(circuitId) ?? [];
    const cutoff = Date.now() - this.windowMs;
    let firstCurrent = 0;
    while (firstCurrent < failures.length && failures[firstCurrent].time < cutoff) firstCurrent++;
    if (firstCurrent > 0) failures.splice(0, firstCurrent);
    if (failures.length === 0) this.failures.delete(circuitId);
    return failures;
  }
}
