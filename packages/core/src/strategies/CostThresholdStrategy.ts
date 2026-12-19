import type { CircuitBreakerStats, ResultMetadata } from '../types/circuit.js';
import type { TripStrategy } from './TripStrategy.js';

type Cost = { cost: number; time: number };

export class CostThresholdStrategy implements TripStrategy {
  readonly name = 'costThreshold';
  private costs = new Map<string, Cost[]>();

  constructor(
    private readonly maxCostPerMinute: number,
    private readonly maxTokensPerCall: number = Number.POSITIVE_INFINITY,
    private readonly windowMs: number = 60000,
  ) {
    if (Number.isNaN(maxCostPerMinute) || maxCostPerMinute <= 0) {
      throw new RangeError('CostThresholdStrategy: maxCostPerMinute must be greater than zero.');
    }
    if (Number.isNaN(maxTokensPerCall) || maxTokensPerCall <= 0) {
      throw new RangeError('CostThresholdStrategy: maxTokensPerCall must be greater than zero.');
    }
    if (!Number.isFinite(windowMs) || windowMs <= 0) {
      throw new RangeError('CostThresholdStrategy: windowMs must be greater than zero.');
    }
  }

  shouldTrip(circuitId = ''): boolean {
    const costs = this.pruneOldCosts(circuitId);
    const totalCost = costs.reduce((sum, entry) => sum + entry.cost, 0);
    return totalCost > this.maxCostPerMinute;
  }

  recordResult(state: CircuitBreakerStats, metadata: ResultMetadata): void {
    const circuitId = state.circuit_id ?? '';
    const costs = this.costs.get(circuitId) ?? [];
    if (
      metadata.costUsd !== undefined &&
      Number.isFinite(metadata.costUsd) &&
      metadata.costUsd >= 0
    ) {
      costs.push({ cost: metadata.costUsd, time: Date.now() });
    }
    if (
      metadata.tokens !== undefined &&
      Number.isFinite(metadata.tokens) &&
      metadata.tokens > this.maxTokensPerCall
    ) {
      costs.push({ cost: Number.POSITIVE_INFINITY, time: Date.now() });
    }
    if (costs.length > 0) this.costs.set(circuitId, costs);
  }

  reset(circuitId?: string): void {
    if (circuitId === undefined) this.costs.clear();
    else this.costs.delete(circuitId);
  }

  private pruneOldCosts(circuitId: string): Cost[] {
    const costs = this.costs.get(circuitId) ?? [];
    const cutoff = Date.now() - this.windowMs;
    let firstCurrent = 0;
    while (firstCurrent < costs.length && costs[firstCurrent].time < cutoff) firstCurrent++;
    if (firstCurrent > 0) costs.splice(0, firstCurrent);
    if (costs.length === 0) this.costs.delete(circuitId);
    return costs;
  }
}
