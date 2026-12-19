import { describe, expect, it } from 'vitest';
import { DefaultMetricsCollector } from '../src/metrics/MetricsCollector.js';
import { ConfidenceThresholdStrategy } from '../src/strategies/ConfidenceThresholdStrategy.js';
import { CostThresholdStrategy } from '../src/strategies/CostThresholdStrategy.js';
import { ErrorThresholdStrategy } from '../src/strategies/ErrorThresholdStrategy.js';
import {
  GradualRecoveryStrategy,
  SingleRecoveryStrategy,
} from '../src/strategies/GradualRecoveryStrategy.js';

describe('strategy configuration validation', () => {
  it('rejects invalid thresholds and windows', () => {
    expect(() => new ErrorThresholdStrategy(0)).toThrow(RangeError);
    expect(() => new ErrorThresholdStrategy(1, 0)).toThrow(RangeError);
    expect(() => new ConfidenceThresholdStrategy(-0.1)).toThrow(RangeError);
    expect(() => new ConfidenceThresholdStrategy(0.5, 0)).toThrow(RangeError);
    expect(() => new CostThresholdStrategy(0)).toThrow(RangeError);
    expect(() => new CostThresholdStrategy(1, 0)).toThrow(RangeError);
    expect(() => new CostThresholdStrategy(1, 1, 0)).toThrow(RangeError);
    expect(() => new GradualRecoveryStrategy(0)).toThrow(RangeError);
  });

  it('resets single recovery globally', () => {
    const strategy = new SingleRecoveryStrategy();
    strategy.onSuccess('a');
    strategy.onSuccess('b');
    strategy.reset();
    expect(strategy.getCurrentPhase('a')).toBe(0);
    expect(strategy.getCurrentPhase('b')).toBe(0);
  });
});

describe('DefaultMetricsCollector retrieval and cleanup', () => {
  it('records and filters readings', () => {
    const metrics = new DefaultMetricsCollector();
    metrics.recordDuration('a', 10);
    metrics.recordDuration('b', 20);
    metrics.recordConfidence('a', 0.8);
    metrics.recordConfidence('b', 0.4);
    metrics.recordCost('a', 0.1, 100);
    metrics.recordCost('b', 0.2, 200);
    expect(metrics.getDurations('a')).toHaveLength(1);
    expect(metrics.getDurations()).toHaveLength(2);
    expect(metrics.getConfidenceReadings('a')).toHaveLength(1);
    expect(metrics.getConfidenceReadings()).toHaveLength(2);
    expect(metrics.getCostReadings('a')).toHaveLength(1);
    expect(metrics.getCostReadings()).toHaveLength(2);
  });

  it('resets one circuit or all circuits', () => {
    const metrics = new DefaultMetricsCollector();
    for (const circuitId of ['a', 'b']) {
      metrics.recordRequest(circuitId, 'success');
      metrics.recordStateChange(circuitId, 'CLOSED', 'OPEN');
      metrics.recordDuration(circuitId, 10);
      metrics.recordConfidence(circuitId, 0.8);
      metrics.recordCost(circuitId, 0.1, 100);
    }
    metrics.reset('a');
    const exposed = metrics.getRequestCounts('b');
    exposed.success = 99;
    expect(metrics.getRequestCounts('b').success).toBe(1);
    expect(metrics.getStateChanges()).toHaveLength(1);
    metrics.reset();
    expect(metrics.getDurations()).toHaveLength(0);
    expect(metrics.getConfidenceReadings()).toHaveLength(0);
    expect(metrics.getCostReadings()).toHaveLength(0);
  });
});
