import { isPageHidden } from '../utils/page-hidden.js';
import type { KeyValueStorage } from '../storage/device-storage.js';
import { CrossTabWriter } from '../storage/cross-tab-writer.js';
import { STORAGE_KEYS } from '../storage/keys.js';
import { sessionOwner } from '../tracking/session.js';
import { KiroraError } from '../errors.js';
import { utf8Length } from '../utils/utf8.js';

/** As `POST /events/batch` expects it. The idempotency key makes resends safe. */
export type QueuedEvent = {
  idempotencyKey: string;
  name: string;
  properties: Record<string, unknown>;
  occurredAt: string;
  /** Where and on what it happened (after `beforeSend`). The queue only stores it. */
  context: Record<string, unknown>;
};

/**
 * Who an event belongs to: the signed-in user's token subject when it was tracked, or
 * null before sign-in until a sign-in adopts it. Kept on the device only, never sent.
 */
export type EventOwner = string | null;

/**
 * `sessionOwner`: for an event tracked before sign-in that continued a signed-in user's
 * session (a reload), whose session it was, as `sessionOwner()` names them.
 */
type StoredEvent = { owner: EventOwner; event: QueuedEvent; sessionOwner?: string };

/**
 * The queue as last read or written, the exact string stored for it and, if it's been
 * counted, that string's UTF-8 size. `exact` is false if reading dropped unreadable
 * entries, so the string has more than `stored`.
 */
type Cache = {
  json: string | null;
  bytes?: number;
  stored: StoredEvent[];
  exact: boolean;
};

/**
 * Past either, the oldest events are dropped (e.g. after a long time offline). The bytes
 * are the stored JSON's, owners included, and well under the usual 5 MB `localStorage`
 * quota, which the site shares with us.
 */
const MAX_QUEUED_EVENTS = 1000;
const MAX_QUEUED_BYTES = 1_000_000;

/** Events added in one tick, waiting to be written together. */
type PendingBatch = {
  stored: StoredEvent[];
  /** Each event's JSON, encoded as it was added, so the write reuses it. */
  jsons: string[];
  /** Resolves with how many events wait once the batch is written. */
  written: Promise<number>;
};

/**
 * Persistent queue shared by all tabs, one per workspace. Each operation re-reads storage
 * under a Web Lock so tabs don't overwrite each other's events.
 *
 * Events tracked before sign-in wait without an owner until a sign-in adopts them, in one
 * locked step, so two tabs can't both take them. An event with an owner only ever goes as
 * that user.
 */
export class EventQueue {
  private readonly key: string;
  /**
   * The queue as last read or written, and the exact string stored for it. Another tab's
   * write changes the string, so a mismatch means parse again; a match skips the parse.
   */
  private cache: Cache = { json: null, bytes: 0, stored: [], exact: true };
  /** Events added this tick, not yet written: they're saved together, in one write. */
  private batch: PendingBatch | undefined;
  /** Every batch not yet written, including those later adds no longer join. */
  private readonly unwritten = new Set<PendingBatch>();

  /** Makes every tab's changes to the queue in turn. */
  private readonly writer: CrossTabWriter;
  /** This tab's operations other than adds still waiting for, or holding, the lock. */
  private waiting = 0;

  constructor(
    private readonly storage: KeyValueStorage & { readonly persistent?: boolean },
    namespace: string,
  ) {
    this.key = STORAGE_KEYS.events(namespace);
    this.writer = new CrossTabWriter(storage, this.key);
  }

  /** Returns how many events wait. Rejects an event too large to keep at all. */
  add(event: QueuedEvent, owner: EventOwner, sessionOwner?: string): Promise<number> {
    const entry: StoredEvent = { owner, event };
    if (sessionOwner !== undefined) {
      entry.sessionOwner = sessionOwner;
    }

    // Encoded once, here: the write reuses it.
    const json = JSON.stringify(entry);

    // `[` and `]` around it, were it the only one.
    if (mayExceed(json, 2) && utf8Length(json) + 2 > MAX_QUEUED_BYTES) {
      return Promise.reject(
        new KiroraError('the event is larger than the queue can keep'),
      );
    }

    // Only with none of this tab's other operations waiting: written ahead of them, the
    // event could be cleared by one asked for before it (consent withdrawn, say).
    if (isPageHidden() && this.waiting === 0) {
      return Promise.resolve(this.addNow(entry, json));
    }

    if (this.batch) {
      this.batch.stored.push(entry);
      this.batch.jsons.push(json);
      return this.batch.written;
    }

    const batch: PendingBatch = {
      stored: [entry],
      jsons: [json],
      written: Promise.resolve(0),
    };
    batch.written = this.writer.exclusively(() => this.writeBatch(batch));
    this.batch = batch;
    this.unwritten.add(batch);
    return batch.written;
  }

  /** Writes `batch`, under the lock, and returns how many events wait. */
  private writeBatch(batch: PendingBatch): number {
    // Later adds start a batch of their own.
    if (this.batch === batch) {
      this.batch = undefined;
    }
    // Written already, as the page was hidden.
    if (!this.unwritten.delete(batch)) {
      return this.read().length;
    }
    return this.append(batch.stored, batch.jsons);
  }

  /**
   * Writes `entry` at once, unlocked, with the batch still waiting, and returns how many
   * events wait. For a hidden page, which may be closing before a lock is granted: only
   * another tab writing in the same instant could race it, and losing the event to the
   * page closing is likelier.
   */
  private addNow(entry: StoredEvent, json: string): number {
    const stored = [entry];
    const jsons = [json];

    // The batch waiting goes first, written now too, so its locked write has nothing
    // left to do; later adds start a batch of their own.
    const waiting = this.batch;
    if (waiting) {
      stored.unshift(...waiting.stored);
      jsons.unshift(...waiting.jsons);
      this.unwritten.delete(waiting);
      this.batch = undefined;
    }

    // Counted like a locked write, so a tab under the lock waits to see it.
    return this.writer.immediately(() => this.append(stored, jsons));
  }

  /**
   * The keys in `keys` no longer waiting, read at once: cleared meanwhile, maybe by another
   * tab as consent was withdrawn, even if it was given again since.
   */
  gone(keys: Set<string>): Set<string> {
    const gone = new Set(keys);
    const unwritten = [...this.unwritten].flatMap(({ stored }) => stored);
    for (const { event } of [...this.read(), ...unwritten]) {
      gone.delete(event.idempotencyKey);
    }
    return gone;
  }

  /**
   * `owner`'s oldest events: only an event's own user ever sends it. `now` reads them at
   * once, unlocked, with those added but not yet written: as the page goes away, a locked
   * read comes too late to send anything. A read alone can't lose another tab's events.
   */
  oldest(count: number, owner: string, now = false): Promise<QueuedEvent[]> {
    const pick = () => {
      const notYetWritten = now && this.batch ? this.batch.stored : [];
      return [...this.read(), ...notYetWritten]
        .filter((stored) => stored.owner === owner)
        .slice(0, count)
        .map((stored) => stored.event);
    };

    if (now) {
      return Promise.resolve(pick());
    }
    return this.inTurn(pick);
  }

  /**
   * Makes the events from before sign-in `owner`'s, as they sign in: from now on they
   * go as `owner` or not at all, whoever signs in next or in another tab. One that
   * continued another user's session leaves that session out, so the two users' visits
   * aren't joined. Nothing moves once `stillSignedIn()` is false: another sign-in replaced
   * this one while it waited for the lock. With `only`, just those keys. Returns their idempotency keys, for
   * `release()`.
   */
  adopt(
    owner: string,
    stillSignedIn: () => boolean,
    only?: ReadonlySet<string>,
  ): Promise<Set<string>> {
    const ownSession = sessionOwner(owner);

    const withoutOthersSession = (adopted: StoredEvent): StoredEvent => {
      const borrowed =
        adopted.sessionOwner !== undefined && adopted.sessionOwner !== ownSession;
      if (!borrowed) {
        return adopted;
      }

      const context = { ...adopted.event.context };
      delete context.sessionId;
      // The marker stays, so an event `release()` gives back is checked again at the
      // next adoption.
      return { ...adopted, event: { ...adopted.event, context } };
    };

    return this.reassign(
      null,
      owner,
      ({ idempotencyKey }) => stillSignedIn() && (only?.has(idempotencyKey) ?? true),
      withoutOthersSession,
    );
  }

  /**
   * Undoes `adopt()` for those of `keys` still waiting as `owner`'s, as a sign-in turns
   * out to have failed: they wait for the next sign-in again.
   */
  async release(owner: string, keys: ReadonlySet<string>): Promise<void> {
    await this.reassign(owner, null, (event) => keys.has(event.idempotencyKey));
  }

  remove(idempotencyKeys: ReadonlySet<string>): Promise<void> {
    if (idempotencyKeys.size === 0) {
      return Promise.resolve();
    }
    return this.keep((stored) => !idempotencyKeys.has(stored.event.idempotencyKey));
  }

  /**
   * Forgets the events `test` picks of those with an owner, leaving those from before
   * sign-in to whoever's next.
   */
  clearOwnedBy(test: (owner: string, event: QueuedEvent) => boolean): Promise<void> {
    return this.keep(
      (stored) => stored.owner === null || !test(stored.owner, stored.event),
    );
  }

  /**
   * The idempotency keys of the events waiting from before sign-in, as of now: `all` of
   * them, and those `borrowed`: tracked while continuing a signed-in user's session
   * (`sessionOwner` set), as after a reload before `identify()`.
   */
  unboundKeys(): Promise<{ all: Set<string>; borrowed: Set<string> }> {
    return this.inTurn(() => {
      const all = new Set<string>();
      const borrowed = new Set<string>();
      for (const stored of this.read()) {
        if (stored.owner !== null) {
          continue;
        }
        all.add(stored.event.idempotencyKey);
        if (stored.sessionOwner !== undefined) {
          borrowed.add(stored.event.idempotencyKey);
        }
      }
      return { all, borrowed };
    });
  }

  /** Forgets those of `keys` still waiting from before sign-in; adopted ones stay. */
  removeUnbound(keys: ReadonlySet<string>): Promise<void> {
    if (keys.size === 0) {
      return Promise.resolve();
    }
    return this.keep(
      (stored) => stored.owner !== null || !keys.has(stored.event.idempotencyKey),
    );
  }

  /**
   * Forgets what a user who signed out left: `subject`'s events and all waiting from
   * before a sign-in. With `subject` not known, only those that continued a signed-in
   * user's session, as a visitor's may still be theirs. Events tracked after `at` (epoch
   * ms), when they signed out, stay for whoever signs in next.
   */
  clearSignedOut(subject: string | undefined, at: number): Promise<void> {
    return this.keep(({ owner, sessionOwner, event }) => {
      if (Date.parse(event.occurredAt) > at) {
        return true;
      }
      return owner === null
        ? subject === undefined && sessionOwner === undefined
        : owner !== subject;
    });
  }

  /** Forgets every event, and the count of writes kept beside them: nothing is left. */
  async clearAll(): Promise<void> {
    await this.keep(() => false);
    await this.writer.forget();
  }

  /**
   * Gives `to` the events of `from` that `picks` picks, in one locked step, and returns
   * their idempotency keys.
   */
  private reassign(
    from: EventOwner,
    to: EventOwner,
    picks: (event: QueuedEvent) => boolean = () => true,
    adjust: (entry: StoredEvent) => StoredEvent = (entry) => entry,
  ): Promise<Set<string>> {
    return this.inTurn(() => {
      const moved = new Set<string>();
      const stored = this.read().map((entry) => {
        if (entry.owner !== from || !picks(entry.event)) {
          return entry;
        }
        moved.add(entry.event.idempotencyKey);
        return adjust({ ...entry, owner: to });
      });
      if (moved.size > 0 || !this.cache.exact) {
        this.write(stored);
      }
      return moved;
    });
  }

  /** Rewrites the queue without what `test` rejects, if that's anything or it's unreadable. */
  private keep(test: (stored: StoredEvent) => boolean): Promise<void> {
    return this.inTurn(() => {
      const stored = this.read();
      const kept = stored.filter(test);
      if (kept.length < stored.length || !this.cache.exact) {
        this.write(kept);
      }
    });
  }

  /** The stored queue, parsed only if it changed since we last read or wrote it. */
  private read(): StoredEvent[] {
    const json = this.storage.getItem(this.key);
    // Its size is only counted if an add needs it.
    if (json !== this.cache.json) {
      this.cache = { json, ...parse(json) };
    }
    return this.cache.stored;
  }

  private write(
    stored: StoredEvent[],
    json = JSON.stringify(stored),
    bytes?: number,
  ): void {
    this.writer.wrote();

    // Emptied by removing the key, except where this page fell back to memory: there,
    // removing it would delete what other tabs have stored since.
    const empty = stored.length === 0 && this.storage.persistent !== false;
    if (empty) {
      this.storage.removeItem(this.key);
    } else {
      this.storage.setItem(this.key, json);
    }

    this.cache = {
      json: empty ? null : json,
      bytes: empty ? 0 : bytes,
      stored,
      exact: true,
    };
  }

  /** Appends `stored` (whose JSON is `jsons`) and returns how many events wait. */
  private append(stored: StoredEvent[], jsons: string[]): number {
    this.read();
    const appending = appended(this.cache, stored, jsons);
    this.write(appending.kept, appending.json, appending.bytes);
    return appending.kept.length;
  }

  /**
   * `exclusively`, counted while it waits: an add while the page is hidden is written at
   * once only with none of these waiting, so it can't jump one asked for before it.
   */
  private inTurn<Result>(operation: () => Result): Promise<Result> {
    // An add asked for after this joins no batch from before it, so it's written after.
    this.batch = undefined;

    this.waiting++;
    const done = this.writer.exclusively(operation);
    const finished = () => {
      this.waiting--;
    };
    done.then(finished, finished);
    return done;
  }
}

/** The stored queue. Skips anything unreadable rather than losing the whole queue to it. */
function parse(json: string | null): Pick<Cache, 'stored' | 'exact'> {
  let entries: unknown;
  try {
    entries = JSON.parse(json ?? '[]');
  } catch {
    return { stored: [], exact: false };
  }
  if (!Array.isArray(entries)) {
    return { stored: [], exact: false };
  }
  const stored = (entries as Partial<StoredEvent>[]).filter(
    (entry): entry is StoredEvent =>
      typeof entry?.event?.idempotencyKey === 'string' &&
      (entry.owner === null || typeof entry.owner === 'string'),
  );
  return { stored, exact: stored.length === entries.length };
}

/**
 * True if `json`, with `extra` bytes more, could be over the byte limit. UTF-8 takes at
 * most 3 bytes a character, so most strings never need counting.
 */
function mayExceed(json: string, extra = 0): boolean {
  return json.length * 3 + extra > MAX_QUEUED_BYTES;
}

/**
 * The queue with `adding` (whose JSON is `addingJsons`) at the end, dropping the oldest
 * past the count or byte limit (`add()` has refused any event over the limit alone), with
 * its JSON and, if counted, that JSON's size.
 */
function appended(
  cache: Cache,
  adding: StoredEvent[],
  addingJsons: string[],
): { kept: StoredEvent[]; json: string; bytes?: number } {
  const all = [...cache.stored, ...adding];
  // An array's JSON is `[` + its items' JSON joined by `,` + `]`.
  const items = addingJsons.join(',');
  const json = appendedJson(cache, items);
  let bytes = mayExceed(json) ? appendedBytes(cache, json, items) : undefined;

  // Drops the oldest until within both limits, always keeping the newest.
  let first = 0;
  // Where the kept items start in `json`.
  let start = 1;
  const overLimit = () => {
    const tooMany = all.length - first > MAX_QUEUED_EVENTS;
    const tooLarge = bytes !== undefined && bytes > MAX_QUEUED_BYTES;
    return tooMany || tooLarge;
  };
  while (first < all.length - 1 && overLimit()) {
    // The item and the comma after it.
    const item = JSON.stringify(all[first]);
    start += item.length + 1;
    if (bytes !== undefined) {
      bytes -= utf8Length(item) + 1;
    }
    first++;
  }

  if (first === 0) {
    return { kept: all, json, bytes };
  }
  return { kept: all.slice(first), json: `[${json.slice(start)}`, bytes };
}

/**
 * The stored queue's JSON with `items` added at the end. Built from the stored string
 * when it matches the queue exactly, rather than encoding up to a megabyte again.
 */
function appendedJson(cache: Cache, items: string): string {
  if (cache.stored.length === 0) {
    return `[${items}]`;
  }
  const before = reusableJson(cache) ?? JSON.stringify(cache.stored);
  return `${before.slice(0, -1)},${items}]`;
}

/** The UTF-8 size of `json`: counted on from the stored size where that's known. */
function appendedBytes(cache: Cache, json: string, items: string): number {
  const reused = reusableJson(cache) !== null && cache.stored.length > 0;
  if (reused && cache.bytes !== undefined) {
    return cache.bytes + 1 + utf8Length(items);
  }
  return utf8Length(json);
}

/** The stored string, if it's exactly the queue cached. */
function reusableJson(cache: Cache): string | null {
  return cache.exact ? cache.json : null;
}
