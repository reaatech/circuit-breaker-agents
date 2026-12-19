import type { CircuitBreakerState } from '@reaatech/circuit-breaker-core';
import Redis from 'ioredis';
import { describe, expect, it } from 'vitest';
import { RedisAdapter } from '../src/adapters/RedisAdapter.js';

const redisUrl = process.env.TEST_REDIS_URL;
const describeLive = redisUrl ? describe : describe.skip;

describeLive('RedisAdapter live integration', () => {
  it('saves state and preserves fencing tokens through a handoff', async () => {
    if (!redisUrl) throw new Error('TEST_REDIS_URL is required for live Redis tests.');
    const redis = new Redis(redisUrl, { maxRetriesPerRequest: 1 });
    const prefix = `cb-live-${Date.now()}-${Math.floor(Math.random() * 100000)}`;
    try {
      const adapter = new RedisAdapter(redis, prefix, 60);
      await adapter.connect();
      const state: CircuitBreakerState = {
        circuit_id: 'live',
        state: 'OPEN',
        failure_count: 2,
        success_count: 0,
        last_failure_time: 123,
        last_state_change: Date.now(),
        half_open_expected_calls: 0,
        half_open_completed_calls: 0,
        backoff_multiplier: 1,
        version: 1,
      };
      await adapter.saveState(state);
      expect((await adapter.loadState('live'))?.last_failure_time).toBe(123);
      await adapter.saveState({
        ...state,
        state: 'CLOSED',
        last_failure_time: undefined,
        version: 2,
      });
      expect((await adapter.loadState('live'))?.last_failure_time).toBeUndefined();

      const first = await adapter.tryAcquireLeadership('instance-1', 1000);
      await adapter.releaseLeadership('instance-1');
      const second = await adapter.tryAcquireLeadership('instance-2', 1000);
      expect(second.fencingToken).toBe(first.fencingToken + 1);
    } finally {
      const keys = await redis.keys(`${prefix}:*`);
      if (keys.length) await redis.del(...keys);
      await redis.quit();
    }
  });
});
