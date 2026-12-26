import { describe, expect, it } from 'vitest';
import { retryDelaySeconds } from './postgres-source';

describe('PostgresJobSource retry backoff', () => {
  it('doubles from 15 s and caps at 10 minutes', () => {
    expect([1, 2, 3, 4].map(retryDelaySeconds)).toEqual([15, 30, 60, 120]);
    expect(retryDelaySeconds(20)).toBe(600);
    expect(retryDelaySeconds(0)).toBe(15);
  });
});
