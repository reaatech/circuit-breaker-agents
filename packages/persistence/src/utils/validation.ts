export function validateLeadershipRequest(instanceId: string, leaseMs: number): void {
  if (typeof instanceId !== 'string' || instanceId.length === 0 || instanceId.length > 256) {
    throw new TypeError('instanceId must be a non-empty string of at most 256 characters.');
  }
  if (!Number.isFinite(leaseMs) || leaseMs <= 0) {
    throw new RangeError('leaseMs must be greater than zero.');
  }
}
