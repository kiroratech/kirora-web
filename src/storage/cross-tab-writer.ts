import { STORAGE_KEY_PREFIX, STORAGE_KEYS } from './keys.js';
import type { KeyValueStorage } from './device-storage.js';
import {
  forgetRevision,
  LockUnavailable,
  readRevision,
  withCrossTabLock,
  writeRevision,
} from './cross-tab-lock.js';
import { wait } from '../utils/timeout.js';
import { webLocks } from '../utils/web-locks.js';

/** Another tab that wrote the key this recently may still be writing it. */
const OTHER_TAB_ACTIVE_MS = 10_000;

/** How long `localStorage` is waited for before going ahead regardless. */
const MAX_CATCH_UP_MS = 100;

/** Long enough for another tab's write to arrive: a task alone isn't, in Chromium. */
const CATCH_UP_PAUSE_MS = 1;

/**
 * Changes to one `localStorage` key that every tab of the site makes in turn, each seeing
 * the others' latest write: the event queue's and the in-app reports'. Each write of the
 * key made under `exclusively()` or `immediately()` must be counted with `wrote()`.
 */
export class CrossTabWriter {
  /** Beside the key: the revision of the write it shows (see `readRevision`). */
  private readonly revisionKey: string;
  /** Writes made, to tell whether a locked operation wrote. */
  private writes = 0;

  constructor(
    private readonly storage: KeyValueStorage & { readonly persistent?: boolean },
    private readonly key: string,
  ) {
    this.revisionKey = STORAGE_KEYS.revision(key);
    watchOtherTabs();
  }

  /** The key was written. */
  wrote(): void {
    this.writes++;
  }

  /**
   * Runs `operation` at once, without waiting for the lock (as for a page that may be
   * closing), counted like a locked write so a tab under the lock waits to see it.
   */
  immediately<Result>(operation: () => Result): Result {
    const { result, revision } = this.run(operation, 0);
    if (revision) {
      writeRevision(this.key, revision).catch(() => undefined);
    }
    return result;
  }

  /** Forgets the count of writes kept beside the key, once the key itself is gone. */
  async forget(): Promise<void> {
    // Both copies, or every tab would wait for a revision `localStorage` no longer shows.
    this.storage.removeItem(this.revisionKey);
    await forgetRevision(this.key).catch(() => undefined);
  }

  /**
   * Runs `operation` under a lock every tab shares: a Web Lock, or where there are none
   * or they're refused (an opaque-origin frame), an IndexedDB transaction. Unlocked only
   * where neither works (IndexedDB refused in a private window, or never opening).
   * Operations run in the order they're asked for.
   */
  exclusively<Result>(operation: () => Result): Promise<Result> {
    const locks = webLocks();

    // Always a tick later, even where a free lock is granted at once, so adds made in the
    // same tick have joined their batch by the time it's written.
    return Promise.resolve().then(() => {
      if (!locks) {
        return this.underIndexedDbLock(operation);
      }

      let ran = false;
      const underWebLock = () => {
        ran = true;
        return this.caughtUpThen(operation);
      };
      // Refused without running (an opaque-origin frame): the IndexedDB lock instead.
      return locks.request(this.key, underWebLock).catch((error: unknown) => {
        if (ran) {
          throw error;
        }
        return this.underIndexedDbLock(operation);
      });
    });
  }

  /**
   * Under the Web Lock: waits for this tab's `localStorage` to show the latest write any
   * tab made (see `readRevision`), runs `operation`, and records its write's revision.
   */
  private async caughtUpThen<Result>(operation: () => Result): Promise<Result> {
    // A page fallen back to memory neither sees other tabs' writes nor shares its own:
    // there's nothing to catch up with.
    if (this.storage.persistent === false) {
      return operation();
    }

    const latest = await readRevision(this.key).catch(() => undefined);
    if (latest === undefined) {
      // Without IndexedDB (some private windows) nothing says which write to wait for.
      // While another tab is writing the queue, a moment lets its latest write arrive: in
      // Chromium that cut the events lost between two busy tabs from about 20% to 0.3%.
      if (writtenElsewhereLately(this.key)) {
        await wait(CATCH_UP_PAUSE_MS);
      }
      return operation();
    }

    // Never for good, as every tab waits on the lock meanwhile: a write lost to a full
    // quota in another tab never shows. By time, as a hidden tab's timers are throttled.
    const giveUpAt = Date.now() + MAX_CATCH_UP_MS;
    while (this.revision() < latest && Date.now() < giveUpAt) {
      await wait(CATCH_UP_PAUSE_MS);
    }

    const { result, revision } = this.run(operation, latest);
    if (revision) {
      await writeRevision(this.key, revision).catch(() => undefined);
    }
    return result;
  }

  /**
   * Under the IndexedDB lock, where there are no Web Locks: tried again shortly while
   * `localStorage` hasn't caught up. Unlocked only where IndexedDB can't be used.
   */
  private async underIndexedDbLock<Result>(operation: () => Result): Promise<Result> {
    if (typeof indexedDB === 'undefined') {
      return operation();
    }

    const giveUpAt = Date.now() + MAX_CATCH_UP_MS;
    // A page fallen back to memory has nothing to catch up with, as above.
    const shared = this.storage.persistent !== false;
    const runIfCaughtUp = (latest: number) => {
      const behind = shared && this.revision() < latest && Date.now() < giveUpAt;
      if (behind) {
        return undefined;
      }
      return this.run(operation, latest);
    };

    while (true) {
      let done: { result: Result } | undefined;
      try {
        done = await withCrossTabLock(this.key, runIfCaughtUp);
      } catch (error) {
        if (error instanceof LockUnavailable) {
          return operation();
        }
        throw error;
      }
      if (done) {
        return done.result;
      }

      // Not caught up yet: the lock is let go, and asked for again shortly.
      await wait(CATCH_UP_PAUSE_MS);
    }
  }

  /**
   * Runs `operation` and, if it wrote (to storage other tabs share), records the write's
   * revision after `latest` beside the queue, and returns it for IndexedDB.
   */
  private run<Result>(
    operation: () => Result,
    latest: number,
  ): { result: Result; revision?: number } {
    const writes = this.writes;
    const result = operation();

    const wroteShared = this.writes !== writes && this.storage.persistent !== false;
    if (!wroteShared) {
      return { result };
    }

    const revision = Math.max(latest, this.revision()) + 1;
    this.storage.setItem(this.revisionKey, String(revision));
    return { result, revision };
  }

  /** The revision of the latest write this tab's `localStorage` shows. */
  private revision(): number {
    return Number(this.storage.getItem(this.revisionKey)) || 0;
  }
}

/** When another tab last wrote each `localStorage` key, as `storage` events tell. */
const writtenElsewhere = new Map<string, number>();
let watchingOtherTabs = false;

function watchOtherTabs(): void {
  if (watchingOtherTabs || typeof addEventListener !== 'function') {
    return;
  }
  watchingOtherTabs = true;
  addEventListener('storage', ({ key }) => {
    // Only the SDK's own: the site's keys are none of its business.
    if (key?.startsWith(STORAGE_KEY_PREFIX)) {
      writtenElsewhere.set(key, Date.now());
    }
  });
}

/** Whether another tab wrote `key` in the last few seconds. */
function writtenElsewhereLately(key: string): boolean {
  return Date.now() - (writtenElsewhere.get(key) ?? 0) < OTHER_TAB_ACTIVE_MS;
}
