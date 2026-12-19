import type { DynamoDBClient, ScanCommandInput } from '@aws-sdk/client-dynamodb';
import {
  type CircuitBreakerState,
  CircuitBreakerStateSchema,
  validateCircuitId,
} from '@reaatech/circuit-breaker-core';
import type { HealthStatus, LeadershipResult, PersistenceAdapter } from '../types/adapter.js';
import { parseState } from '../utils/parseState.js';
import { validateLeadershipRequest } from '../utils/validation.js';

async function importDynamoDBModules() {
  const [client, util] = await Promise.all([
    import('@aws-sdk/client-dynamodb'),
    import('@aws-sdk/util-dynamodb'),
  ]);
  return { ...client, ...util };
}

let modulesPromise: ReturnType<typeof importDynamoDBModules> | undefined;

function loadDynamoDBModules(): ReturnType<typeof importDynamoDBModules> {
  modulesPromise ??= importDynamoDBModules();
  return modulesPromise;
}

export class DynamoDBAdapter implements PersistenceAdapter {
  private connected = false;

  constructor(
    private readonly client: DynamoDBClient,
    private readonly tableName: string = 'circuit_breakers',
    private readonly ttlSeconds: number = 86400,
  ) {
    if (!tableName) throw new TypeError('DynamoDB tableName must be non-empty.');
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1) {
      throw new RangeError('DynamoDB ttlSeconds must be a positive integer.');
    }
  }

  async connect(): Promise<void> {
    const { DescribeTableCommand } = await loadDynamoDBModules();
    try {
      await this.client.send(new DescribeTableCommand({ TableName: this.tableName }));
      this.connected = true;
    } catch (error) {
      this.connected = false;
      throw error;
    }
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    this.client.destroy();
  }

  isConnected(): boolean {
    return this.connected;
  }

  async saveState(state: CircuitBreakerState): Promise<void> {
    const validated = CircuitBreakerStateSchema.parse(state);
    const { PutItemCommand, marshall } = await loadDynamoDBModules();
    await this.client.send(
      new PutItemCommand({
        TableName: this.tableName,
        Item: marshall(
          {
            PK: `CIRCUIT#${validated.circuit_id}`,
            SK: 'STATE',
            ...validated,
            ttl: Math.floor(Date.now() / 1000) + this.ttlSeconds,
          },
          { removeUndefinedValues: true },
        ),
        ConditionExpression: 'attribute_not_exists(#version) OR #version < :version',
        ExpressionAttributeNames: { '#version': 'version' },
        ExpressionAttributeValues: marshall({ ':version': validated.version }),
      }),
    );
  }

  async loadState(circuitId: string): Promise<CircuitBreakerState | null> {
    validateCircuitId(circuitId);
    const { GetItemCommand, marshall, unmarshall } = await loadDynamoDBModules();
    const result = await this.client.send(
      new GetItemCommand({
        TableName: this.tableName,
        Key: marshall({ PK: `CIRCUIT#${circuitId}`, SK: 'STATE' }),
      }),
    );
    if (!result.Item) return null;
    return parseState(unmarshall(result.Item));
  }

  async deleteState(circuitId: string): Promise<void> {
    validateCircuitId(circuitId);
    const { DeleteItemCommand, marshall } = await loadDynamoDBModules();
    await this.client.send(
      new DeleteItemCommand({
        TableName: this.tableName,
        Key: marshall({ PK: `CIRCUIT#${circuitId}`, SK: 'STATE' }),
      }),
    );
  }

  async saveBatch(states: CircuitBreakerState[]): Promise<void> {
    for (const state of states) await this.saveState(state);
  }

  async loadAll(): Promise<CircuitBreakerState[]> {
    const { ScanCommand, marshall, unmarshall } = await loadDynamoDBModules();
    const results: CircuitBreakerState[] = [];
    let exclusiveStartKey: ScanCommandInput['ExclusiveStartKey'];
    do {
      const result = await this.client.send(
        new ScanCommand({
          TableName: this.tableName,
          FilterExpression: 'begins_with(PK, :prefix)',
          ExpressionAttributeValues: marshall({ ':prefix': 'CIRCUIT#' }),
          ExclusiveStartKey: exclusiveStartKey,
        }),
      );
      for (const item of result.Items ?? []) {
        const parsed = parseState(unmarshall(item));
        if (parsed) results.push(parsed);
      }
      exclusiveStartKey = result.LastEvaluatedKey;
    } while (exclusiveStartKey);
    return results;
  }

  async tryAcquireLeadership(instanceId: string, leaseMs: number): Promise<LeadershipResult> {
    validateLeadershipRequest(instanceId, leaseMs);
    const { GetItemCommand, PutItemCommand, marshall, unmarshall } = await loadDynamoDBModules();
    const leaderKey = 'LEADER#circuit_breaker_sync';
    const now = Date.now();
    const leaseExpiry = now + leaseMs;

    try {
      const existing = await this.client.send(
        new GetItemCommand({
          TableName: this.tableName,
          Key: marshall({ PK: leaderKey, SK: 'LEADER' }),
        }),
      );

      let newToken = 1;
      let conditionExpression = 'attribute_not_exists(PK)';
      if (existing.Item) {
        const data = unmarshall(existing.Item);
        const leaseExpires = Number(data.lease_expires_at ?? 0);
        const leaderId = typeof data.leader_id === 'string' ? data.leader_id : '';
        const fencingToken = Number(data.fencing_token ?? 0);
        if (leaseExpires > now && leaderId !== instanceId) {
          return { isLeader: false, fencingToken };
        }
        newToken = fencingToken + 1;
        conditionExpression = 'leader_id = :instanceId OR lease_expires_at < :now';
      }

      await this.client.send(
        new PutItemCommand({
          TableName: this.tableName,
          Item: marshall({
            PK: leaderKey,
            SK: 'LEADER',
            leader_id: instanceId,
            lease_expires_at: leaseExpiry,
            fencing_token: newToken,
            updated_at: now,
          }),
          ConditionExpression: conditionExpression,
          ExpressionAttributeValues: marshall({
            ...(conditionExpression.includes(':instanceId') && { ':instanceId': instanceId }),
            ...(conditionExpression.includes(':now') && { ':now': now }),
          }),
        }),
      );
      return { isLeader: true, fencingToken: newToken };
    } catch (error) {
      if (!(error instanceof Error) || error.name !== 'ConditionalCheckFailedException')
        throw error;
      const existing = await this.client.send(
        new GetItemCommand({
          TableName: this.tableName,
          Key: marshall({ PK: leaderKey, SK: 'LEADER' }),
        }),
      );
      if (existing.Item) {
        const data = unmarshall(existing.Item);
        return { isLeader: false, fencingToken: Number(data.fencing_token ?? 0) };
      }
      return { isLeader: false, fencingToken: 0 };
    }
  }

  async releaseLeadership(instanceId: string): Promise<void> {
    const { GetItemCommand, PutItemCommand, marshall, unmarshall } = await loadDynamoDBModules();
    const Key = marshall({ PK: 'LEADER#circuit_breaker_sync', SK: 'LEADER' });
    try {
      const existing = await this.client.send(
        new GetItemCommand({ TableName: this.tableName, Key }),
      );
      if (!existing.Item) return;
      const data = unmarshall(existing.Item);
      if (data.leader_id !== instanceId) return;
      await this.client.send(
        new PutItemCommand({
          TableName: this.tableName,
          Item: marshall(
            {
              ...data,
              leader_id: '',
              lease_expires_at: 0,
              updated_at: Date.now(),
            },
            { removeUndefinedValues: true },
          ),
          ConditionExpression: 'leader_id = :instanceId',
          ExpressionAttributeValues: marshall({ ':instanceId': instanceId }),
        }),
      );
    } catch (error) {
      if (error instanceof Error && error.name === 'ConditionalCheckFailedException') return;
      throw error;
    }
  }

  async healthCheck(): Promise<HealthStatus> {
    const start = Date.now();
    try {
      const { DescribeTableCommand } = await loadDynamoDBModules();
      await this.client.send(new DescribeTableCommand({ TableName: this.tableName }));
      return { healthy: true, latencyMs: Date.now() - start };
    } catch (error) {
      return { healthy: false, latencyMs: Date.now() - start, message: String(error) };
    }
  }
}
