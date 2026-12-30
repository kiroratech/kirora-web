// An app's `beforeSend` may itself call identify(), logout(), setTrackingConsent() or
// destroy(), or do so on a new client. Run there and then, they'd get ahead of the event it
// was given, which is only queued once it answers: a logout() would miss it, and leave it
// to the next user. So they act once the track() call is over, as if called right after it.

/** What waits for the track() call under way, on any client; undefined with none. */
let waitingCalls: (() => void)[] | undefined;

/** Runs `step`, part of a track() call, then what `afterTracking()` held meanwhile. */
export function whileTracking(step: () => void): void {
  if (waitingCalls) {
    step();
    return;
  }
  const calls: (() => void)[] = (waitingCalls = []);
  try {
    step();
  } finally {
    waitingCalls = undefined;
    calls.forEach((call) => call());
  }
}

/** Runs `act` at once, or as soon as the track() call under way is over. */
export function afterTracking<T>(act: () => Promise<T>): Promise<T> {
  const calls = waitingCalls;
  if (!calls) {
    return act();
  }
  return new Promise((resolve) => {
    calls.push(() => resolve(act()));
  });
}
