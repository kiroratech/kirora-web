import { afterEach, describe, expect, it, vi } from 'vitest';

import { Backoff } from '../src/utils/backoff.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Backoff', () => {
  it('doubles from the first wait, never waiting past the most unless asked', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.999);
    const backoff = new Backoff(5_000, 300_000);
    const waits = Array.from({ length: 10 }, () => backoff.nextWait());
    expect(waits[0]).toBeGreaterThanOrEqual(5_000);
    expect(Math.max(...waits)).toBe(300_000);
    // Kirora's Retry-After wins, even past the most.
    expect(backoff.nextWait(600_000)).toBe(600_000);
  });
});
