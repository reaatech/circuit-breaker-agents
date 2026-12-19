import type {
  DynamoDBClient,
  GetItemCommandOutput,
  ScanCommandOutput,
} from '@aws-sdk/client-dynamodb';
import type { CircuitBreakerState } from '@reaatech/circuit-breaker-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DynamoDBAdapter } from '../src/adapters/DynamoDBAdapter.js';

function createMockDynamoDBClient(): DynamoDBClient {
  const items = new Map<string, Record<string, unknown>>();

  const send = vi.fn(
    async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
      const cmdName = command.constructor.name;

      if (cmdName === 'GetItemCommand') {
        const key = command.input.Key as Record<string, unknown>;
        const pkAttr = key.PK as { S?: string } | undefined;
        const skAttr = key.SK as { S?: string } | undefined;
        const pk = pkAttr?.S ?? '';
        const sk = skAttr?.S ?? '';
        const item = items.get(`${pk}#${sk}`);
        return { Item: item ?? undefined } as GetItemCommandOutput;
      }

      if (cmdName === 'PutItemCommand') {
        const key = command.input.Item as Record<string, unknown>;
        const pkAttr = key.PK as { S?: string } | undefined;
        const skAttr = key.SK as { S?: string } | undefined;
        const pk = pkAttr?.S ?? '';
        const sk = skAttr?.S ?? '';
        items.set(`${pk}#${sk}`, command.input.Item as Record<string, unknown>);
        return {};
      }

      if (cmdName === 'DeleteItemCommand') {
        const key = command.input.Key as Record<string, unknown>;
        const pkAttr = key.PK as { S?: string } | undefined;
        const skAttr = key.SK as { S?: string } | undefined;
        const pk = pkAttr?.S ?? '';
        const sk = skAttr?.S ?? '';
        items.delete(`${pk}#${sk}`);
        return {};
      }

      if (cmdName === 'ScanCommand') {
        const prefixAttr = (
          command.input.ExpressionAttributeValues as Record<string, unknown> | undefined
        )?.[':prefix'] as { S?: string } | undefined;
        const prefix = prefixAttr?.S ?? '';
        const allItems = Array.from(items.values()).filter((item) => {
          const pkAttr = item.PK as { S?: string } | undefined;
          const pk = pkAttr?.S ?? '';
          return pk.startsWith(prefix);
        });
        return { Items: allItems } as ScanCommandOutput;
      }

      return {};
    },
  );

  return {
    send,
    destroy: vi.fn(),
  } as unknown as DynamoDBClient;
}

function makeState(overrides: Partial<CircuitBreakerState> = {}): CircuitBreakerState {
  return {
    circuit_id: 'test-circuit',
    state: 'CLOSED',
    failure_count: 0,
    success_count: 0,
    last_state_change: Date.now(),
    half_open_expected_calls: 0,
    half_open_completed_calls: 0,
    backoff_multiplier: 1,
    version: 1,
    ...overrides,
  };
}

describe('DynamoDBAdapter', () => {
  let mockClient: DynamoDBClient;
  let adapter: DynamoDBAdapter;

  beforeEach(() => {
    mockClient = createMockDynamoDBClient();
    adapter = new DynamoDBAdapter(mockClient);
  });

  it('should connect successfully', async () => {
    await adapter.connect();
    expect(adapter.isConnected()).toBe(true);
  });

  it('should save and load state', async () => {
    const state = makeState();
    await adapter.saveState(state);
    const loaded = await adapter.loadState('test-circuit');
    expect(loaded?.circuit_id).toBe('test-circuit');
    expect(loaded?.state).toBe('CLOSED');
  });

  it('should delete state', async () => {
    await adapter.saveState(makeState());
    await adapter.deleteState('test-circuit');
    const loaded = await adapter.loadState('test-circuit');
    expect(loaded).toBeNull();
  });

  it('should save batch', async () => {
    await adapter.saveBatch([makeState({ circuit_id: 'a' }), makeState({ circuit_id: 'b' })]);
    const all = await adapter.loadAll();
    expect(all).toHaveLength(2);
  });

  it('should acquire leadership', async () => {
    const result = await adapter.tryAcquireLeadership?.('instance-1', 5000);
    expect(result.isLeader).toBe(true);
    expect(result.fencingToken).toBe(1);
  });

  it('should not allow another instance to acquire leadership', async () => {
    await adapter.tryAcquireLeadership?.('instance-1', 5000);
    const result = await adapter.tryAcquireLeadership?.('instance-2', 5000);
    expect(result.isLeader).toBe(false);
  });

  it('should release leadership without resetting the fencing token', async () => {
    await adapter.tryAcquireLeadership?.('instance-1', 5000);
    await adapter.releaseLeadership?.('instance-1');

    const result = await adapter.tryAcquireLeadership?.('instance-2', 5000);
    expect(result.isLeader).toBe(true);
    expect(result.fencingToken).toBe(2);
  });

  it('should return healthy from healthCheck', async () => {
    const health = await adapter.healthCheck();
    expect(health.healthy).toBe(true);
  });

  it('should throw on connect error', async () => {
    const failingClient = createMockDynamoDBClient();
    failingClient.send = vi.fn(async () => {
      throw new Error('connection failed');
    });
    const failingAdapter = new DynamoDBAdapter(failingClient);
    await expect(failingAdapter.connect()).rejects.toThrow('connection failed');
    expect(failingAdapter.isConnected()).toBe(false);
  });

  it('should return unhealthy from healthCheck on error', async () => {
    const failingClient = createMockDynamoDBClient();
    failingClient.send = vi.fn(async (command: { constructor: { name: string } }) => {
      if (command.constructor.name === 'DescribeTableCommand') {
        throw new Error('health check failed');
      }
      return {};
    });
    const failingAdapter = new DynamoDBAdapter(failingClient);
    const health = await failingAdapter.healthCheck();
    expect(health.healthy).toBe(false);
    expect(health.message).toBe('Error: health check failed');
  });

  it('should return empty array from loadAll when no items', async () => {
    const emptyClient = createMockDynamoDBClient();
    const emptyAdapter = new DynamoDBAdapter(emptyClient);
    const all = await emptyAdapter.loadAll();
    expect(all).toEqual([]);
  });

  it('should surface tryAcquireLeadership service errors', async () => {
    const failingClient = createMockDynamoDBClient();
    failingClient.send = vi.fn(async (command: { constructor: { name: string } }) => {
      if (command.constructor.name === 'GetItemCommand') {
        throw new Error('dynamodb error');
      }
      return {};
    });
    const failingAdapter = new DynamoDBAdapter(failingClient);
    await expect(failingAdapter.tryAcquireLeadership?.('instance-1', 5000)).rejects.toThrow(
      'dynamodb error',
    );
  });

  it('should filter invalid data in loadAll', async () => {
    // Manually put invalid item
    const rawClient = createMockDynamoDBClient();
    rawClient.send = vi.fn(
      async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
        const cmdName = command.constructor.name;
        if (cmdName === 'DescribeTableCommand') {
          return { Table: { TableName: 'circuit_breakers', TableStatus: 'ACTIVE' } };
        }

        if (cmdName === 'ScanCommand') {
          return {
            Items: [
              {
                PK: { S: 'CIRCUIT#valid' },
                SK: { S: 'STATE' },
                circuit_id: { S: 'valid' },
                state: { S: 'CLOSED' },
                last_state_change: { N: '1' },
                version: { N: '1' },
              },
              { PK: { S: 'CIRCUIT#invalid' }, SK: { S: 'STATE' }, invalid: { S: 'true' } },
            ],
          };
        }
        return {};
      },
    );
    const rawAdapter = new DynamoDBAdapter(rawClient);
    const all = await rawAdapter.loadAll();
    expect(all).toHaveLength(1);
    expect(all[0].circuit_id).toBe('valid');
  });
});

describe('DynamoDB pagination regressions', () => {
  it('loads every scan page', async () => {
    const page = (id: string) => ({
      PK: { S: `CIRCUIT#${id}` },
      SK: { S: 'STATE' },
      circuit_id: { S: id },
      state: { S: 'CLOSED' },
      last_state_change: { N: '1' },
      version: { N: '1' },
    });
    const nextKey = { PK: { S: 'CIRCUIT#a' }, SK: { S: 'STATE' } };
    const send = vi.fn(async (command: { constructor: { name: string } }) => {
      if (command.constructor.name !== 'ScanCommand') return {};
      return send.mock.calls.length === 1
        ? { Items: [page('a')], LastEvaluatedKey: nextKey }
        : { Items: [page('b')] };
    });
    const adapter = new DynamoDBAdapter({ send, destroy: vi.fn() } as unknown as DynamoDBClient);
    const states = await adapter.loadAll();
    expect(states.map((state) => state.circuit_id)).toEqual(['a', 'b']);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][0]).toMatchObject({ input: { ExclusiveStartKey: nextKey } });
  });
});

describe('DynamoDB adapter edge cases', () => {
  it('validates constructor and leadership inputs', async () => {
    const client = createMockDynamoDBClient();
    expect(() => new DynamoDBAdapter(client, '')).toThrow(TypeError);
    expect(() => new DynamoDBAdapter(client, 'table', 0)).toThrow(RangeError);
    const adapter = new DynamoDBAdapter(client);
    await expect(adapter.tryAcquireLeadership('', 1000)).rejects.toThrow(TypeError);
    await expect(adapter.tryAcquireLeadership('instance', 0)).rejects.toThrow(RangeError);
  });

  it('renews a lease and allows takeover after expiry', async () => {
    vi.useFakeTimers();
    try {
      const adapter = new DynamoDBAdapter(createMockDynamoDBClient());
      const first = await adapter.tryAcquireLeadership('instance-1', 1000);
      const renewed = await adapter.tryAcquireLeadership('instance-1', 1000);
      expect(renewed.fencingToken).toBe(first.fencingToken + 1);
      vi.advanceTimersByTime(1001);
      const takenOver = await adapter.tryAcquireLeadership('instance-2', 1000);
      expect(takenOver.isLeader).toBe(true);
      expect(takenOver.fencingToken).toBe(renewed.fencingToken + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('handles missing and foreign leaders during release', async () => {
    const adapter = new DynamoDBAdapter(createMockDynamoDBClient());
    await adapter.releaseLeadership('missing');
    await adapter.tryAcquireLeadership('instance-1', 1000);
    await adapter.releaseLeadership('instance-2');
    const renewed = await adapter.tryAcquireLeadership('instance-1', 1000);
    expect(renewed.isLeader).toBe(true);
  });

  it('surfaces release service failures', async () => {
    const client = createMockDynamoDBClient();
    client.send = vi.fn(async () => {
      throw new Error('service unavailable');
    });
    const adapter = new DynamoDBAdapter(client);
    await expect(adapter.releaseLeadership('instance-1')).rejects.toThrow('service unavailable');
  });

  it('destroys the client on disconnect', async () => {
    const client = createMockDynamoDBClient();
    const adapter = new DynamoDBAdapter(client);
    await adapter.disconnect();
    expect(adapter.isConnected()).toBe(false);
    expect(client.destroy).toHaveBeenCalledOnce();
  });
});
