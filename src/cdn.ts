import * as sdk from './index.js';
import type { KiroraOptions } from './index.js';
import { asHeld, type HeldCall } from './tracking/page-context.js';
import { logger, type Log } from './utils/log.js';

/**
 * Calls that can wait as long as the visit lasts: `showMessage()` settles only once the
 * message shows, perhaps after a sign-in later in the queue. Each is made in its turn, but
 * the next call doesn't wait for it.
 */
const UNAWAITED = new Set(['showMessage']);

/**
 * Calls made ahead of the queue, in their own order, as an `identify()` queued before may
 * take a while and show messages meanwhile: none may show once the page has paused them,
 * or in colours the page has changed.
 */
const AT_ONCE = new Set(['pauseInApp', 'resumeInApp', 'setColorScheme', 'setInboxTheme']);

/**
 * Methods the loader snippet doesn't queue: a prompt can't wait for the click to pass,
 * and the rest answer something. See `replay()`.
 */
type Unqueued =
  'requestPushPermission' | 'getPushStatus' | 'getInboxMessages' | 'flush' | 'destroy';

/** A call the loader snippet queued, with when and where it was made. */
type QueuedCall = [method: keyof sdk.Kirora, args: unknown[], held: HeldCall];

/** What the loader snippet leaves on `window.kirora`: options and queued calls. */
type Snippet = QueuedCall[] &
  Partial<Pick<sdk.Kirora, Unqueued>> & {
    options?: KiroraOptions;
    start?: HeldCall;
  };

/** The same exports as the npm package, plus `init()` for script-tag sites. */
const scriptTagGlobal = {
  ...sdk,
  init: (options: KiroraOptions) => new sdk.Kirora(options),
};

declare global {
  interface Window {
    Kirora: typeof scriptTagGlobal;
    kirora?: Snippet | sdk.Kirora;
  }
}

window.Kirora = scriptTagGlobal;

const snippet = window.kirora;
if (Array.isArray(snippet) && snippet.options) {
  const { options } = snippet;
  // Start the session and first page view from when the loader ran.
  const kirora = asHeld(snippet.start, () => new sdk.Kirora(options));
  // A permission prompt must happen during the click, so these go straight through.
  snippet.requestPushPermission = () => kirora.requestPushPermission();
  snippet.getPushStatus = () => kirora.getPushStatus();
  snippet.getInboxMessages = () => kirora.getInboxMessages();
  snippet.flush = () => kirora.flush();
  snippet.destroy = () => kirora.destroy();
  void replay(snippet, kirora, logger(options.logLevel));
}

/**
 * Makes the snippet's calls in order, each finished before the next, so a `track()` after
 * `identify()` or `logout()` belongs to whoever that left signed in. Calls the page makes
 * meanwhile still reach the snippet, so they wait their turn too. Then `window.kirora`
 * becomes the SDK, and calls still made through the snippet go straight to it.
 */
async function replay(calls: Snippet, kirora: sdk.Kirora, log: Log): Promise<void> {
  const inTurn = (queued: QueuedCall[]) =>
    queued.filter((call) => {
      const atOnce = AT_ONCE.has(call[0]);
      if (atOnce) {
        void make(kirora, call, log);
      }
      return !atOnce;
    });
  const waiting = inTurn(calls);
  calls.push = (...queued) => waiting.push(...inTurn(queued));
  // `waiting.length` is read each time round, as the page may add more.
  for (let next = 0; next < waiting.length; next++) {
    await make(kirora, waiting[next]!, log);
  }
  // The page may keep a reference to the snippet from before the script loaded, e.g. a
  // `kirora` variable, whose methods queue here: from now on each call is made at once.
  calls.push = (...queued) => {
    for (const call of queued) {
      void make(kirora, call, log);
    }
    return calls.length;
  };
  window.kirora = kirora;
}

/** Makes one queued call on the SDK. A failure is logged, as the page can't catch it. */
async function make(
  kirora: sdk.Kirora,
  [method, args, held]: QueuedCall,
  log: Log,
): Promise<void> {
  // Called with `.apply(kirora, …)` below.
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const call = kirora[method] as (...args: unknown[]) => unknown;
  if (typeof call !== 'function') {
    return;
  }
  const failed = (error: unknown) => log('error', `${method} failed`, error);
  try {
    // The held call's time and page are only needed while it's made, not awaited.
    const made = asHeld(held, () => call.apply(kirora, args));
    if (UNAWAITED.has(method)) {
      Promise.resolve(made).catch(failed);
      return;
    }
    await made;
  } catch (error) {
    failed(error);
  }
}
