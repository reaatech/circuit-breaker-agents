import {
  type CircuitBreakerState,
  CircuitBreakerStateSchema,
  validateCircuitId,
} from '@reaatech/circuit-breaker-core';
import type { HealthStatus, PersistenceAdapter } from '../types/adapter.js';

export class InMemoryAdapter implements PersistenceAdapter {
  private states = new Map<string, CircuitBreakerState>();
  private connected = true;

  async connect(): Promise<void> {
    this.connected = true;
  }

  async disconnect(): Promise<void> {
    this.connected = false;
  }

  isConnected(): boolean {
    return this.connected;
  }

  async saveState(state: CircuitBreakerState): Promise<void> {
    const validated = CircuitBreakerStateSchema.parse(state);
    const existing = this.states.get(validated.circuit_id);
    if (existing && existing.version >= validated.version) return;
    this.states.set(validated.circuit_id, structuredClone(validated));
  }

  async loadState(circuitId: string): Promise<CircuitBreakerState | null> {
    validateCircuitId(circuitId);
    const state = this.states.get(circuitId);
    return state ? structuredClone(state) : null;
  }

  async deleteState(circuitId: string): Promise<void> {
    validateCircuitId(circuitId);
    this.states.delete(circuitId);
  }

  async saveBatch(states: CircuitBreakerState[]): Promise<void> {
    for (const state of states) await this.saveState(state);
  }

  async loadAll(): Promise<CircuitBreakerState[]> {
    return Array.from(this.states.values(), (state) => structuredClone(state));
  }

  async healthCheck(): Promise<HealthStatus> {
    return { healthy: this.connected };
  }

  clear(): void {
    this.states.clear();
  }
}
