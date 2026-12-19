import type { CircuitBreakerStats, ResultMetadata } from '../types/circuit.js';
import type { TripStrategy } from './TripStrategy.js';

type Score = { score: number; time: number };

export class ConfidenceThresholdStrategy implements TripStrategy {
  readonly name = 'confidenceThreshold';
  private scores = new Map<string, Score[]>();

  constructor(
    private readonly minConfidence: number,
    private readonly windowMs: number = 60000,
  ) {
    if (!Number.isFinite(minConfidence) || minConfidence < 0 || minConfidence > 1) {
      throw new RangeError('ConfidenceThresholdStrategy: minConfidence must be between 0 and 1.');
    }
    if (!Number.isFinite(windowMs) || windowMs <= 0) {
      throw new RangeError('ConfidenceThresholdStrategy: windowMs must be greater than zero.');
    }
  }

  shouldTrip(circuitId = ''): boolean {
    const scores = this.pruneOldScores(circuitId);
    if (scores.length === 0) return false;
    const avg = scores.reduce((sum, entry) => sum + entry.score, 0) / scores.length;
    return avg < this.minConfidence;
  }

  recordResult(state: CircuitBreakerStats, metadata: ResultMetadata): void {
    if (metadata.confidence === undefined || !Number.isFinite(metadata.confidence)) return;
    const circuitId = state.circuit_id ?? '';
    const scores = this.scores.get(circuitId) ?? [];
    scores.push({ score: metadata.confidence, time: Date.now() });
    this.scores.set(circuitId, scores);
  }

  reset(circuitId?: string): void {
    if (circuitId === undefined) this.scores.clear();
    else this.scores.delete(circuitId);
  }

  private pruneOldScores(circuitId: string): Score[] {
    const scores = this.scores.get(circuitId) ?? [];
    const cutoff = Date.now() - this.windowMs;
    let firstCurrent = 0;
    while (firstCurrent < scores.length && scores[firstCurrent].time < cutoff) firstCurrent++;
    if (firstCurrent > 0) scores.splice(0, firstCurrent);
    if (scores.length === 0) this.scores.delete(circuitId);
    return scores;
  }
}
