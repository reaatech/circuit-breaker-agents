import { CircuitOpenError, CircuitTimeoutError } from './CircuitBreakerError.js';
import type { MetricsCollector } from './metrics/MetricsCollector.js';
import { DefaultMetricsCollector, NoOpMetricsCollector } from './metrics/MetricsCollector.js';
import { StateMachine } from './StateMachine.js';
import { ConfidenceThresholdStrategy } from './strategies/ConfidenceThresholdStrategy.js';
import { CostThresholdStrategy } from './strategies/CostThresholdStrategy.js';
import { ErrorThresholdStrategy } from './strategies/ErrorThresholdStrategy.js';
import {
  GradualRecoveryStrategy,
  SingleRecoveryStrategy,
} from './strategies/GradualRecoveryStrategy.js';
import type { RecoveryStrategy, TripStrategy } from './strategies/TripStrategy.js';
import type { CircuitBreakerStats, CircuitState, ResultMetadata } from './types/circuit.js';
import { CircuitBreakerStateSchema, validateCircuitId } from './types/circuit.js';
import type {
  CircuitBreakerOptions,
  CorePersistenceAdapter,
  ExecutionContext,
} from './types/config.js';
import type { CircuitEvent, CircuitEventType, EventHandler } from './types/events.js';

function validatePositiveInteger(name: string, value: number | undefined): void {
  if (value !== undefined && (!Number.isInteger(value) || value < 1)) {
    throw new RangeError(`${name} must be a positive integer.`);
  }
}

function validatePositiveDuration(name: string, value: number | undefined): void {
  if (value !== undefined && (!Number.isFinite(value) || value <= 0)) {
    throw new RangeError(`${name} must be greater than zero.`);
  }
}

function validateOptions(options: CircuitBreakerOptions): void {
  validateCircuitId(options.name);
  validatePositiveInteger('failureThreshold', options.failureThreshold);
  validatePositiveInteger('maxBackoffMultiplier', options.maxBackoffMultiplier);
  validatePositiveInteger('recoveryMaxCalls', options.recoveryMaxCalls);
  validatePositiveDuration('failureWindowMs', options.failureWindowMs);
  validatePositiveDuration('confidenceWindowMs', options.confidenceWindowMs);
  validatePositiveDuration('costWindowMs', options.costWindowMs);
  validatePositiveDuration('recoveryTimeoutMs', options.recoveryTimeoutMs);
  validatePositiveDuration('halfOpenTimeoutMs', options.halfOpenTimeoutMs);
  if (
    options.requestTimeoutMs !== undefined &&
    (!Number.isFinite(options.requestTimeoutMs) || options.requestTimeoutMs < 0)
  ) {
    throw new RangeError('requestTimeoutMs must be zero or greater.');
  }
  if (
    options.minConfidence !== undefined &&
    (!Number.isFinite(options.minConfidence) ||
      options.minConfidence < 0 ||
      options.minConfidence > 1)
  ) {
    throw new RangeError('minConfidence must be between 0 and 1.');
  }
  if (
    options.maxCostPerMinute !== undefined &&
    (Number.isNaN(options.maxCostPerMinute) || options.maxCostPerMinute <= 0)
  ) {
    throw new RangeError('maxCostPerMinute must be greater than zero.');
  }
  if (
    options.maxTokensPerCall !== undefined &&
    (Number.isNaN(options.maxTokensPerCall) || options.maxTokensPerCall <= 0)
  ) {
    throw new RangeError('maxTokensPerCall must be greater than zero.');
  }
}

export class CircuitBreaker {
  private readonly name: string;
  private readonly stateMachine: StateMachine;
  private readonly tripStrategies: TripStrategy[];
  private readonly recoveryStrategy: RecoveryStrategy;
  private readonly eventHandlers = new Map<CircuitEventType, Set<EventHandler>>();
  private readonly metricsCollector: MetricsCollector;
  private readonly persistence?: CorePersistenceAdapter;
  private readonly loadedCircuits = new Set<string>();
  private readonly pendingLoads = new Map<string, Promise<void>>();
  private readonly generations = new Map<string, number>();
  private readonly options: Required<
    Pick<
      CircuitBreakerOptions,
      | 'failureThreshold'
      | 'failureWindowMs'
      | 'recoveryTimeoutMs'
      | 'halfOpenTimeoutMs'
      | 'maxBackoffMultiplier'
      | 'requestTimeoutMs'
      | 'metricsEnabled'
    >
  >;

  constructor(options: CircuitBreakerOptions) {
    validateOptions(options);
    this.name = options.name;
    this.options = {
      failureThreshold: options.failureThreshold ?? 5,
      failureWindowMs: options.failureWindowMs ?? 60000,
      recoveryTimeoutMs: options.recoveryTimeoutMs ?? 30000,
      halfOpenTimeoutMs: options.halfOpenTimeoutMs ?? 60000,
      maxBackoffMultiplier: options.maxBackoffMultiplier ?? 8,
      requestTimeoutMs: options.requestTimeoutMs ?? 30000,
      metricsEnabled: options.metricsEnabled ?? true,
    };

    this.stateMachine = new StateMachine(this.options);
    this.persistence = options.persistence;
    this.metricsCollector =
      options.metricsCollector ??
      (this.options.metricsEnabled ? new DefaultMetricsCollector() : new NoOpMetricsCollector());

    this.tripStrategies = [];
    if (options.failureStrategy) {
      this.tripStrategies.push(options.failureStrategy);
    } else {
      this.tripStrategies.push(
        new ErrorThresholdStrategy(this.options.failureThreshold, this.options.failureWindowMs),
      );
    }
    if (options.minConfidence !== undefined) {
      this.tripStrategies.push(
        new ConfidenceThresholdStrategy(options.minConfidence, options.confidenceWindowMs),
      );
    }
    if (options.maxCostPerMinute !== undefined || options.maxTokensPerCall !== undefined) {
      this.tripStrategies.push(
        new CostThresholdStrategy(
          options.maxCostPerMinute ?? Number.POSITIVE_INFINITY,
          options.maxTokensPerCall ?? Number.POSITIVE_INFINITY,
          options.costWindowMs,
        ),
      );
    }

    this.recoveryStrategy =
      options.recoveryStrategy === 'single'
        ? new SingleRecoveryStrategy()
        : new GradualRecoveryStrategy(options.recoveryMaxCalls ?? 16);
  }

  async execute<T>(operation: () => Promise<T>, context?: ExecutionContext<T>): Promise<T> {
    const circuitId = context?.circuitId ?? this.name;
    validateCircuitId(circuitId);
    await this.ensureStateLoaded(circuitId);

    const timeoutMs = context?.timeoutMs ?? this.options.requestTimeoutMs;
    if (context?.forceRoute) {
      return this.withTimeout(operation(), timeoutMs, circuitId);
    }

    const preExecState = this.readState(circuitId);
    if (preExecState === 'OPEN') {
      this.metricsCollector.recordRequest(circuitId, 'open');
      if (context?.fallback) {
        return this.withTimeout(context.fallback(), timeoutMs, circuitId);
      }

      const stats = this.stateMachine.getStats(circuitId);
      const elapsed = Date.now() - stats.last_state_change;
      const effectiveTimeout = this.options.recoveryTimeoutMs * stats.backoff_multiplier;
      const timeUntilRetry = Math.max(0, effectiveTimeout - elapsed);
      throw new CircuitOpenError(circuitId, timeUntilRetry);
    }

    if (preExecState === 'HALF_OPEN') {
      const stats = this.stateMachine.getStats(circuitId);
      if (stats.half_open_expected_calls === 0) {
        this.stateMachine.setHalfOpenExpectedCalls(
          circuitId,
          this.recoveryStrategy.getExpectedCalls(circuitId),
        );
        void this.maybeSaveState(circuitId);
      }
      if (!this.stateMachine.canExecute(circuitId)) {
        this.metricsCollector.recordRequest(circuitId, 'open');
        throw new CircuitOpenError(circuitId, 0);
      }
      this.stateMachine.incrementInFlight(circuitId);
    }

    const startTime = Date.now();
    try {
      const result = await this.withTimeout(operation(), timeoutMs, circuitId);
      const duration = Date.now() - startTime;

      let metadata: ResultMetadata = {};
      if (context?.onSuccess) {
        try {
          metadata = context.onSuccess(result) ?? {};
        } catch (error) {
          this.emit('callbackError', circuitId, { source: 'onSuccess', error: String(error) });
        }
      }

      this.stateMachine.recordSuccess(circuitId);
      this.emit('success', circuitId, { duration, metadata });
      this.metricsCollector.recordRequest(circuitId, 'success');
      this.metricsCollector.recordDuration(circuitId, duration);
      if (metadata.confidence !== undefined) {
        this.metricsCollector.recordConfidence(circuitId, metadata.confidence);
      }
      if (metadata.costUsd !== undefined || metadata.tokens !== undefined) {
        this.metricsCollector.recordCost(circuitId, metadata.costUsd ?? 0, metadata.tokens ?? 0);
      }

      const currentState = this.readState(circuitId);
      const recoveryCompleted = preExecState === 'HALF_OPEN' && currentState === 'CLOSED';
      if (recoveryCompleted) this.recoveryStrategy.onSuccess(circuitId);
      if (!recoveryCompleted) this.evaluateTripStrategies(circuitId, metadata);
      void this.maybeSaveState(circuitId);
      return result;
    } catch (error) {
      const duration = Date.now() - startTime;
      const timedOut = error instanceof CircuitTimeoutError;
      let metadata: ResultMetadata = { error: true };
      if (context?.onFailure) {
        try {
          metadata = { error: true, ...context.onFailure(error) };
        } catch (callbackError) {
          this.emit('callbackError', circuitId, {
            source: 'onFailure',
            error: String(callbackError),
          });
        }
      }

      if (preExecState === 'HALF_OPEN') this.recoveryStrategy.onFailure(circuitId);
      this.stateMachine.recordFailure(circuitId);
      this.emit(timedOut ? 'timeout' : 'failure', circuitId, {
        duration,
        error: error instanceof Error ? error.message : String(error),
        metadata,
      });
      this.metricsCollector.recordRequest(circuitId, timedOut ? 'timeout' : 'failure');
      this.metricsCollector.recordDuration(circuitId, duration);
      this.evaluateTripStrategies(circuitId, metadata);
      void this.maybeSaveState(circuitId);
      throw error;
    } finally {
      if (preExecState === 'HALF_OPEN') this.stateMachine.decrementInFlight(circuitId);
    }
  }

  getState(circuitId?: string): CircuitState {
    const id = circuitId ?? this.name;
    validateCircuitId(id);
    return this.readState(id);
  }

  getStats(circuitId?: string): CircuitBreakerStats {
    const id = circuitId ?? this.name;
    validateCircuitId(id);
    return this.stateMachine.getStats(id);
  }

  recordResult(circuitId: string, metadata: ResultMetadata): void {
    validateCircuitId(circuitId);
    this.evaluateTripStrategies(circuitId, metadata);
    void this.maybeSaveState(circuitId);
  }

  reset(circuitId?: string): void {
    const id = circuitId ?? this.name;
    validateCircuitId(id);
    const previousState = this.readState(id);
    this.stateMachine.reset(id);
    for (const strategy of this.tripStrategies) strategy.reset(id);
    this.recoveryStrategy.reset(id);
    this.metricsCollector.reset?.(id);
    this.emit('stateChange', id, { from: previousState, to: 'CLOSED', reason: 'manual' });
    this.metricsCollector.recordStateChange(id, previousState, 'CLOSED');
    void this.maybeSaveState(id);
  }

  forceState(circuitId: string, state: CircuitState): void {
    validateCircuitId(circuitId);
    const previousState = this.readState(circuitId);
    this.stateMachine.forceState(circuitId, state);
    if (state === 'CLOSED') {
      for (const strategy of this.tripStrategies) strategy.reset(circuitId);
      this.recoveryStrategy.reset(circuitId);
    } else if (state === 'HALF_OPEN') {
      for (const strategy of this.tripStrategies) strategy.reset(circuitId);
      this.stateMachine.setHalfOpenExpectedCalls(
        circuitId,
        this.recoveryStrategy.getExpectedCalls(circuitId),
      );
    }
    this.emit('stateChange', circuitId, { from: previousState, to: state, reason: 'force' });
    this.metricsCollector.recordStateChange(circuitId, previousState, state);
    void this.maybeSaveState(circuitId);
  }

  evict(circuitId?: string): void {
    const id = circuitId ?? this.name;
    validateCircuitId(id);
    this.generations.set(id, this.generation(id) + 1);
    this.stateMachine.evict(id);
    this.loadedCircuits.delete(id);
    for (const strategy of this.tripStrategies) strategy.reset(id);
    this.metricsCollector.reset?.(id);
    this.recoveryStrategy.reset(id);
  }

  on(event: CircuitEventType, handler: EventHandler): void {
    if (!this.eventHandlers.has(event)) this.eventHandlers.set(event, new Set());
    this.eventHandlers.get(event)?.add(handler);
  }

  off(event: CircuitEventType, handler: EventHandler): void {
    this.eventHandlers.get(event)?.delete(handler);
  }

  private readState(circuitId: string): CircuitState {
    const previousState = this.stateMachine.getStats(circuitId).state;
    const state = this.stateMachine.getState(circuitId);
    if (state !== previousState) {
      if (state === 'HALF_OPEN') {
        for (const strategy of this.tripStrategies) strategy.reset(circuitId);
        this.stateMachine.setHalfOpenExpectedCalls(
          circuitId,
          this.recoveryStrategy.getExpectedCalls(circuitId),
        );
      }
      const reason = state === 'HALF_OPEN' ? 'recoveryTimeout' : 'halfOpenTimeout';
      this.emit('stateChange', circuitId, { from: previousState, to: state, reason });
      this.metricsCollector.recordStateChange(circuitId, previousState, state);
      if (state === 'OPEN') this.recoveryStrategy.onFailure(circuitId);
      void this.maybeSaveState(circuitId);
    }
    return state;
  }

  private evaluateTripStrategies(circuitId: string, metadata: ResultMetadata): void {
    const stats = this.stateMachine.getStats(circuitId);
    for (const strategy of this.tripStrategies) {
      try {
        strategy.recordResult(stats, metadata);
        if (!strategy.shouldTrip(circuitId)) continue;
        const previousState = this.stateMachine.getStats(circuitId).state;
        if (previousState !== 'OPEN') {
          this.stateMachine.forceState(circuitId, 'OPEN');
          this.emit('stateChange', circuitId, {
            from: previousState,
            to: 'OPEN',
            reason: strategy.name,
          });
          this.metricsCollector.recordStateChange(circuitId, previousState, 'OPEN');
        }
        break;
      } catch (error) {
        this.emit('callbackError', circuitId, {
          source: `strategy:${strategy.name}`,
          error: String(error),
        });
      }
    }
  }

  private generation(circuitId: string): number {
    return this.generations.get(circuitId) ?? 0;
  }

  private async ensureStateLoaded(circuitId: string): Promise<void> {
    if (!this.persistence || this.loadedCircuits.has(circuitId)) return;
    const pending = this.pendingLoads.get(circuitId);
    if (pending) {
      await pending;
      return;
    }

    const loadPromise = this.loadPersistedState(circuitId, this.generation(circuitId));
    this.pendingLoads.set(circuitId, loadPromise);
    try {
      await loadPromise;
    } finally {
      this.pendingLoads.delete(circuitId);
    }
  }

  private async loadPersistedState(circuitId: string, generation: number): Promise<void> {
    try {
      const persisted = await this.persistence?.loadState(circuitId);
      if (generation !== this.generation(circuitId)) return;
      if (persisted) {
        const validated = CircuitBreakerStateSchema.parse(persisted);
        this.stateMachine.loadPersistedState(circuitId, validated);
      }
    } catch (error) {
      this.emit('persistenceError', circuitId, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (generation === this.generation(circuitId)) this.loadedCircuits.add(circuitId);
  }

  private emit(type: CircuitEventType, circuitId: string, data: Record<string, unknown>): void {
    const handlers = this.eventHandlers.get(type);
    if (!handlers || handlers.size === 0) return;
    const event: CircuitEvent = {
      type,
      circuit_id: circuitId,
      timestamp: Date.now(),
      data,
    };

    for (const handler of handlers) {
      try {
        handler(event);
      } catch (error) {
        const errorHandlers = this.eventHandlers.get('callbackError');
        if (errorHandlers && errorHandlers.size > 0 && type !== 'callbackError') {
          const errorEvent: CircuitEvent = {
            type: 'callbackError',
            circuit_id: circuitId,
            timestamp: Date.now(),
            data: { source: `handler:${type}`, error: String(error) },
          };
          for (const errorHandler of errorHandlers) {
            try {
              errorHandler(errorEvent);
            } catch {}
          }
        }
      }
    }
  }

  private withTimeout<T>(promise: Promise<T>, timeoutMs: number, circuitId: string): Promise<T> {
    if (timeoutMs <= 0) return promise;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const actualState = this.stateMachine.getStats(circuitId).state;
        reject(new CircuitTimeoutError(circuitId, timeoutMs, actualState));
      }, timeoutMs);
      timer.unref?.();
      promise.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error) => {
          clearTimeout(timer);
          reject(error instanceof Error ? error : new Error(String(error)));
        },
      );
    });
  }

  private async maybeSaveState(circuitId: string): Promise<void> {
    if (!this.persistence) return;
    try {
      const stats = this.stateMachine.getStats(circuitId);
      await this.persistence.saveState({
        circuit_id: stats.circuit_id,
        state: stats.state,
        failure_count: stats.failure_count,
        success_count: stats.success_count,
        last_failure_time: stats.last_failure_time,
        last_state_change: stats.last_state_change,
        half_open_expected_calls: stats.half_open_expected_calls,
        half_open_completed_calls: stats.half_open_completed_calls,
        backoff_multiplier: stats.backoff_multiplier,
        version: stats.version,
      });
    } catch (error) {
      this.emit('persistenceError', circuitId, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
