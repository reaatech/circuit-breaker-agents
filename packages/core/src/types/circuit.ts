import { z } from 'zod';

export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export const CIRCUIT_ID_PATTERN = /^[a-zA-Z0-9_:.-]+$/;
export const MAX_CIRCUIT_ID_LENGTH = 256;

export function validateCircuitId(circuitId: string): void {
  if (
    typeof circuitId !== 'string' ||
    circuitId.length === 0 ||
    circuitId.length > MAX_CIRCUIT_ID_LENGTH ||
    !CIRCUIT_ID_PATTERN.test(circuitId)
  ) {
    throw new TypeError(
      `Circuit ID must be 1-${MAX_CIRCUIT_ID_LENGTH} characters and contain only letters, numbers, _, :, ., or -.`,
    );
  }
}

const CircuitIdSchema = z.string().max(MAX_CIRCUIT_ID_LENGTH).regex(CIRCUIT_ID_PATTERN);

export const CircuitBreakerStateSchema = z.object({
  circuit_id: CircuitIdSchema,
  state: z.enum(['CLOSED', 'OPEN', 'HALF_OPEN']),
  failure_count: z.number().int().min(0).default(0),
  success_count: z.number().int().min(0).default(0),
  last_failure_time: z.number().int().nonnegative().optional(),
  last_state_change: z.number().int().nonnegative(),
  half_open_expected_calls: z.number().int().min(0).default(0),
  half_open_completed_calls: z.number().int().min(0).default(0),
  backoff_multiplier: z.number().int().min(1).default(1),
  version: z.number().int().min(1).default(1),
});

export type CircuitBreakerState = z.infer<typeof CircuitBreakerStateSchema>;

export interface CircuitBreakerStats {
  circuit_id: string;
  state: CircuitState;
  failure_count: number;
  success_count: number;
  last_failure_time?: number;
  last_state_change: number;
  half_open_expected_calls: number;
  half_open_completed_calls: number;
  half_open_in_flight_calls: number;
  backoff_multiplier: number;
  version: number;
  total_calls: number;
  total_failures: number;
  total_successes: number;
}

export interface ResultMetadata {
  confidence?: number;
  costUsd?: number;
  tokens?: number;
  latencyMs?: number;
  error?: boolean;
}
