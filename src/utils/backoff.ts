import { MAX_TIMER_MS } from './timeout.js';

/** The usual first wait after a failure, and the longest (in-app Confirm and reports). */
export const RETRY_MS = 5_000;
export const MAX_RETRY_MS = 5 * 60_000;

/**
 * The wait before trying again: from `first`, doubling after each failure up to `most`,
 * with jitter so many clients don't retry in step. The jitter only adds: a wait is never
 * shorter than its step (clause 14.4 asks for at least 5 seconds), nor than asked. Nor
 * is it longer than `most` (5 minutes in clause 14.4), unless Kirora asks for longer.
 */
export class Backoff {
  private next: number;

  constructor(
    private readonly first: number,
    private readonly most: number,
  ) {
    this.next = first;
  }

  /** A failure: the wait before the next try, at least `atLeast` (e.g. `Retry-After`). */
  failed(atLeast = 0): number {
    const jittered = Math.min(this.next * (1 + Math.random() / 2), this.most);
    const wait = Math.max(jittered, atLeast);
    this.next = Math.min(this.next * 2, this.most);
    return Math.min(wait, MAX_TIMER_MS);
  }

  /** A success: the next failure waits `first` again. */
  succeeded(): void {
    this.next = this.first;
  }
}
