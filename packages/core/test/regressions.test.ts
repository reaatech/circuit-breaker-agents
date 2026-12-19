import { afterEach, describe, expect, it, vi } from 'vitest';
import { CircuitBreaker } from '../src/CircuitBreaker.js';
import { CircuitTimeoutError } from '../src/CircuitBreakerError.js';
import { StateMachine } from '../src/StateMachine.js';
import type { CircuitBreakerState } from '../src/types/circuit.js';

const fail = () => Promise.reject(new Error('failure'));
const succeed = () => Promise.resolve('ok');

afterEach(() => {
  vi.useRealTimers();
});

describe('circuit isolation and lifecycle regressions', () => {
  it('isolates failure history between circuit IDs', async () => {
    const breaker = new CircuitBreaker({ name: 'default', failureThreshold: 2 });
    await breaker.execute(fail, { circuitId: 'a' }).catch(() => {});
    await breaker.execute(fail, { circuitId: 'b' }).catch(() => {});
    expect(breaker.getState('a')).toBe('CLOSED');
    expect(breaker.getState('b')).toBe('CLOSED');

    await breaker.execute(fail, { circuitId: 'a' }).catch(() => {});
    expect(breaker.getState('a')).toBe('OPEN');
    expect(breaker.getState('b')).toBe('CLOSED');
  });

  it('clears trip history on reset so recovery stays closed', async () => {
    const breaker = new CircuitBreaker({ name: 'test', failureThreshold: 1 });
    await breaker.execute(fail).catch(() => {});
    expect(breaker.getState()).toBe('OPEN');
    breaker.reset();
    await breaker.execute(succeed);
    expect(breaker.getState()).toBe('CLOSED');
  });

  it('clears trip history on eviction', async () => {
    const breaker = new CircuitBreaker({ name: 'test', failureThreshold: 2 });
    await breaker.execute(fail).catch(() => {});
    breaker.evict();
    await breaker.execute(fail).catch(() => {});
    expect(breaker.getState()).toBe('CLOSED');
  });

  it('advances gradual recovery once per completed recovery cycle', async () => {
    vi.useFakeTimers();
    const breaker = new CircuitBreaker({
      name: 'test',
      failureThreshold: 1,
      recoveryTimeoutMs: 10,
    });

    await breaker.execute(fail).catch(() => {});
    vi.advanceTimersByTime(10);
    await breaker.execute(succeed);
    expect(breaker.getState()).toBe('CLOSED');

    await breaker.execute(fail).catch(() => {});
    vi.advanceTimersByTime(10);
    expect(breaker.getState()).toBe('HALF_OPEN');
    expect(breaker.getStats().half_open_expected_calls).toBe(2);
    await breaker.execute(succeed);
    await breaker.execute(succeed);
    expect(breaker.getState()).toBe('CLOSED');

    await breaker.execute(fail).catch(() => {});
    vi.advanceTimersByTime(10);
    expect(breaker.getState()).toBe('HALF_OPEN');
    expect(breaker.getStats().half_open_expected_calls).toBe(4);
  });

  it('handles timeouts as failures for callbacks and trip strategies', async () => {
    const onFailure = vi.fn();
    const breaker = new CircuitBreaker({
      name: 'test',
      failureThreshold: 1,
      requestTimeoutMs: 5,
    });
    await expect(
      breaker.execute(() => new Promise(() => {}), { onFailure }),
    ).rejects.toBeInstanceOf(CircuitTimeoutError);
    expect(onFailure).toHaveBeenCalledOnce();
    expect(breaker.getState()).toBe('OPEN');
  });

  it('emits and persists lazy recovery transitions', () => {
    vi.useFakeTimers();
    const persistence = {
      loadState: vi.fn().mockResolvedValue(null),
      saveState: vi.fn().mockResolvedValue(undefined),
    };
    const breaker = new CircuitBreaker({ name: 'test', recoveryTimeoutMs: 10, persistence });
    const stateChange = vi.fn();
    breaker.on('stateChange', stateChange);
    breaker.forceState('test', 'OPEN');
    persistence.saveState.mockClear();
    stateChange.mockClear();

    vi.advanceTimersByTime(10);
    expect(breaker.getState()).toBe('HALF_OPEN');
    expect(stateChange).toHaveBeenCalledOnce();
    expect(stateChange.mock.calls[0][0].data).toMatchObject({
      from: 'OPEN',
      to: 'HALF_OPEN',
      reason: 'recoveryTimeout',
    });
    expect(persistence.saveState).toHaveBeenCalledWith(
      expect.objectContaining({ state: 'HALF_OPEN', half_open_expected_calls: 1 }),
    );
  });

  it('does not resurrect evicted state when an old load completes', async () => {
    let resolveLoad: (state: CircuitBreakerState) => void;
    const persistence = {
      loadState: vi.fn(
        () =>
          new Promise<CircuitBreakerState>((resolve) => {
            resolveLoad = resolve;
          }),
      ),
      saveState: vi.fn().mockResolvedValue(undefined),
    };
    const breaker = new CircuitBreaker({ name: 'test', persistence });
    const execution = breaker.execute(succeed);
    breaker.evict();
    resolveLoad?.({
      circuit_id: 'test',
      state: 'OPEN',
      failure_count: 5,
      success_count: 0,
      last_state_change: Date.now(),
      half_open_expected_calls: 0,
      half_open_completed_calls: 0,
      backoff_multiplier: 1,
      version: 2,
    });
    await execution;
    expect(breaker.getState()).toBe('CLOSED');
  });

  it('rejects invalid circuit IDs and configuration', async () => {
    expect(() => new CircuitBreaker({ name: 'invalid/path' })).toThrow(TypeError);
    expect(() => new CircuitBreaker({ name: 'test', failureThreshold: 0 })).toThrow(RangeError);
    const breaker = new CircuitBreaker({ name: 'test' });
    await expect(breaker.execute(succeed, { circuitId: '../other' })).rejects.toThrow(TypeError);
    expect(() => breaker.getStats('invalid/path')).toThrow(TypeError);
  });

  it('increments persistence versions for counter-only changes', () => {
    const machine = new StateMachine({
      failureThreshold: 2,
      recoveryTimeoutMs: 10,
      halfOpenTimeoutMs: 10,
      maxBackoffMultiplier: 4,
    });
    const initial = machine.getStats('test').version;
    machine.recordSuccess('test');
    expect(machine.getStats('test').version).toBeGreaterThan(initial);
    const afterSuccess = machine.getStats('test').version;
    machine.recordFailure('test');
    expect(machine.getStats('test').version).toBeGreaterThan(afterSuccess);
  });
});
