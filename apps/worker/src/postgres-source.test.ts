import { describe, expect, it } from 'vitest';
import { jitteredRetryDelaySeconds, retryDelaySeconds } from './postgres-source';

describe('PostgresJobSource retry backoff', () => {
  it('doubles from 15 s and caps at 10 minutes', () => {
    expect([1, 2, 3, 4].map(retryDelaySeconds)).toEqual([15, 30, 60, 120]);
    expect(retryDelaySeconds(20)).toBe(600);
    expect(retryDelaySeconds(0)).toBe(15);
  });

  it('adds ±20% jitter around the exponential delay (M10)', () => {
    expect(jitteredRetryDelaySeconds(1, () => 0)).toBe(12);
    expect(jitteredRetryDelaySeconds(1, () => 0.5)).toBe(15);
    expect(jitteredRetryDelaySeconds(1, () => 1)).toBe(18);
    expect(jitteredRetryDelaySeconds(20, () => 1)).toBe(720);
    for (let i = 0; i < 50; i++) {
      const d = jitteredRetryDelaySeconds(3);
      expect(d).toBeGreaterThanOrEqual(48);
      expect(d).toBeLessThanOrEqual(72);
    }
  });
});
