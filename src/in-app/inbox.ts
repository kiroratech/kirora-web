// One customer's inbox (Message Format clause 5.6, Template clause 5.3): entries kept in
// step with Kirora over the stream, and the calls that read and delete them.

import type { ClientApi } from '../api/client-api.js';
import { isApiError } from '../errors.js';
import type { SignedInUser } from '../identity/identity.js';
import type { InboxMessage } from '../types.js';
import type { Log } from '../utils/log.js';
import { MAX_TIMER_MS, settledBy } from '../utils/timeout.js';
import {
  checkInboxEntry,
  checkInboxSettings,
  type InboxEntry,
  type InboxSettings,
} from './delivery.js';
import { mayOpen } from './links.js';
import type { NewReport } from './reports.js';

/** What the inbox holds, as saved with the session and passed to a new tab. */
export type InboxSnapshot = {
  entries: InboxEntry[];
  unreadCount: number;
  settings?: InboxSettings;
  nextCursor?: string | null;
};

/** Older entries fetched at a time, when the list reaches its end. */
const PAGE_SIZE = 50;

type InboxDependencies = {
  api: ClientApi;
  user: () => SignedInUser;
  /** The site's `linkSchemes`: schemes a link may open besides https. */
  linkSchemes: readonly string[];
  /** Offers a link to the site's `handleDeepLink`: true if the site opened it itself. */
  openLink: (url: string) => boolean;
  /** Opens a link the site didn't, once reports are stored. */
  leave: (url: string) => void;
  report: (report: NewReport) => void;
  log: Log;
  /** The inbox changed: saved, passed to other tabs and told to the site. */
  changed: () => void;
  /** Kirora's time now, which expiry is measured against; undefined until it's known. */
  now: () => number | undefined;
  /** Connects again at once, for the panel's Try again: false if it can't now. */
  retry: () => boolean;
};

/**
 * Whether Kirora holds an entry read, or not at all (`gone`), as last heard, while calls
 * about it are unanswered.
 */
type ConfirmedState = {
  read: boolean;
  gone?: boolean;
  at: number;
  unanswered: number;
  expiresAt: number;
};

/** What an entry adds to the count: 1 while it's unread and still there. */
const unreadWeight = ({ read, gone }: { read: boolean; gone?: boolean }): number =>
  read || gone ? 0 : 1;

export class Inbox {
  private entries = new Map<string, InboxEntry>();
  /** After a full Connect, the entries arriving before `ready`, which replace the rest. */
  private incoming: Map<string, InboxEntry> | undefined;
  /** Unread in the whole inbox, as Kirora holds it: without the calls still unanswered. */
  private count = 0;
  settings: InboxSettings | undefined;
  /** Whether a whole list is held: from Kirora, another tab, or before a reload. */
  loaded = false;
  /** Since when Kirora can't be reached, or undefined while it can be, or is being tried. */
  downSince: number | undefined;
  /** Hears when `loaded` or `downSince` change, which the site's listeners don't. */
  onStatus: (() => void) | undefined;
  /** Messages read here before, so a first read is reported once (clause 15.2). */
  private readonly reported = new Set<string>();
  /**
   * What last set each entry, and when Kirora last gave the count: Kirora, another tab,
   * or a call here. A failed call undoes only what nothing has changed since.
   */
  private lastChangeId = 0;
  private readonly changeIds = new Map<string, number>();
  /** By entry, what a refused call goes back to. */
  private readonly confirmed = new Map<string, ConfirmedState>();
  private countChangeId = 0;
  /** The latest change made here, and how many are still unanswered. */
  private latest = 0;
  private unanswered = 0;
  /** Changes waiting their turn, each sent or dropped when called. */
  private readonly waiting: ((dropped?: boolean) => void)[] = [];
  /** How many are being sent: one at a time, unless the page is going. */
  private sending = 0;
  /** Settles once every change made so far has been answered or dropped. */
  private allSent: Promise<unknown> = Promise.resolve();
  /** Read changes and deletions made while a full Connect's entries arrive. */
  private connectChanges = new Map<string, boolean | 'deleted'>();
  /** When the full Connect whose entries are arriving began. */
  private connectedAt = 0;
  /** By message that came live since then, when it did: all marked read later includes it. */
  private readonly cameLive = new Map<string, number>();
  /**
   * What the answers that come meanwhile do, kept until `ready`: only the entries say
   * whether the new count includes a change.
   */
  private answeredEarly: (() => void)[] = [];
  private stopped = false;
  /** Wakes when the next entry expires. */
  private expiryTimer: ReturnType<typeof setTimeout> | undefined;
  /** Where older entries than those held start, at `GET /inbox`; null when there are none. */
  private nextCursor: string | null = null;
  /** The page being fetched, which a second call waits for. */
  private fetching: Promise<void> | undefined;
  /** Changes to entries not held while a page is fetched: it may hold them as they were. */
  private fetchChanges = new Map<string, boolean | 'deleted'>();
  /**
   * The latest Mark all as read, and the messages of pages that arrived since, which it
   * read too, to go back unread with it if it's refused.
   */
  private readAll: { changeId: number; held: InboxEntry[]; answered?: true } | undefined;
  /** Marks of all as read still unanswered. */
  private readingAll = 0;

  constructor(private readonly deps: InboxDependencies) {}

  /** The session ended. */
  stop(): void {
    this.stopped = true;
    clearTimeout(this.expiryTimer);
  }

  /** Unread in the whole inbox, with what was changed here and is still unanswered. */
  get unreadCount(): number {
    let count = this.count;
    if (this.readingAll) {
      // Those not loaded are read too.
      count = 0;
      this.entries.forEach(({ read }) => (count += read ? 0 : 1));
      return count;
    }
    for (const [messageId, confirmed] of this.confirmed) {
      const entry = this.entries.get(messageId);
      count += (entry && !entry.read ? 1 : 0) - unreadWeight(confirmed);
    }
    return Math.max(0, count);
  }

  /** Kirora gave the count, as of `at`. It leaves out what has expired, so that goes first. */
  private setCount(count: number, at: number): void {
    this.expire();
    this.count = count;
    this.countChangeId = at;
  }

  /**
   * Expired entries go. Answers when the next one expires. Not before Kirora's time is
   * known: by a device clock that runs ahead, valid entries would go. Nor while a full
   * Connect's entries arrive: those held are about to be replaced.
   */
  private expire(): number {
    const now = this.deps.now();
    let next = Infinity;
    if (now === undefined || this.incoming) {
      return next;
    }
    for (const [messageId, entry] of this.entries) {
      if (entry.expiresAt > now) {
        next = Math.min(next, entry.expiresAt);
        continue;
      }
      const confirmed = this.confirmed.get(messageId);
      this.count = Math.max(0, this.count - unreadWeight(confirmed ?? entry));
      if (confirmed) {
        confirmed.gone = true;
      }
      this.entries.delete(messageId);
      this.deps.log('debug', `Inbox message ${messageId} left out: it has expired`);
    }
    // Those being deleted here expire too.
    for (const [messageId, confirmed] of this.confirmed) {
      if (!this.entries.has(messageId) && confirmed.expiresAt <= now) {
        this.count = Math.max(0, this.count - unreadWeight(confirmed));
        confirmed.gone = true;
      }
    }
    return next;
  }

  /** Something changed: expired entries go, and the next expiry is awaited. */
  private changed(): void {
    clearTimeout(this.expiryTimer);
    // A call answered after the session ended changes nothing anyone sees.
    if (this.stopped) {
      return;
    }
    const next = this.expire();
    if (next < Infinity) {
      this.expiryTimer = setTimeout(
        () => this.changed(),
        Math.min(next - this.deps.now()!, MAX_TIMER_MS),
      );
    }
    this.deps.changed();
  }

  /**
   * Connected: the settings, and unless nothing changed, the unread count. The entries
   * that follow, up to `ready`, are all there are.
   */
  connected(data: Record<string, unknown>): void {
    // Reached: shown with the rest by the `changed()` below.
    this.downSince = undefined;
    const settings = checkInboxSettings(data.inbox);
    if (settings) {
      this.settings = settings;
    } else if (data.inbox !== undefined) {
      this.deps.log(
        'debug',
        "The workspace's inbox settings are not valid: the last valid ones, or the SDK's own, are used",
      );
    }
    if (data.unchanged !== true) {
      this.incoming = new Map();
      this.connectChanges.clear();
      this.cameLive.clear();
      // What was changed here and is still unanswered stays as the customer sees it.
      this.confirmed.forEach((_, messageId) =>
        this.connectChanges.set(
          messageId,
          this.entries.get(messageId)?.read ?? 'deleted',
        ),
      );
      // The newest entries only: older ones are fetched again when they're wanted.
      this.nextCursor =
        typeof data.inboxNextCursor === 'string' ? data.inboxNextCursor : null;
      this.connectedAt = ++this.lastChangeId;
      if (typeof data.unreadCount === 'number') {
        this.setCount(data.unreadCount, this.lastChangeId);
      }
    } else {
      this.incoming = undefined;
      this.settleEarly();
    }
    this.changed();
  }

  /**
   * The entries sent at Connect replace those held: one gone meanwhile isn't among them.
   * What changed here as they arrived still holds.
   */
  ready(): void {
    if (this.incoming) {
      // Not sent again, so not in the new count as something still to take off.
      for (const [messageId, confirmed] of this.confirmed) {
        if (
          !this.incoming.has(messageId) &&
          (this.changeIds.get(messageId) ?? 0) < this.connectedAt
        ) {
          confirmed.gone = true;
        }
      }
      for (const [messageId, change] of this.connectChanges) {
        const entry = this.incoming.get(messageId);
        if (change === 'deleted') {
          this.incoming.delete(messageId);
        } else if (entry) {
          entry.read = change;
        }
      }
      for (const entry of this.incoming.values()) {
        if (!this.connectChanges.has(entry.messageId)) {
          this.readWithAll(entry, this.cameLive.get(entry.messageId) ?? this.connectedAt);
        }
      }
      this.connectChanges.clear();
      this.entries = this.incoming;
      this.incoming = undefined;
      this.loaded = true;
      this.settleEarly();
      this.changed();
    }
  }

  private settleEarly(): void {
    this.answeredEarly.splice(0).forEach((settle) => settle());
  }

  /** Kirora was reached (`true`), or the stream to it is down. */
  reachable(reached: boolean): void {
    const downSince = reached ? undefined : (this.downSince ?? Date.now());
    if (downSince !== this.downSince) {
      this.downSince = downSince;
      this.onStatus?.();
    }
  }

  /** The panel's Try again: connects at once. */
  retry(): void {
    if (this.deps.retry()) {
      this.reachable(true);
    }
  }

  /** An `inbox` event: an entry at Connect, or a new one later. */
  receive(data: Record<string, unknown>): void {
    const entry = checkInboxEntry(
      data.delivery,
      data.read,
      data.deletable,
      this.deps.log,
    );
    if (!entry) {
      return;
    }
    const known = this.entries.get(entry.messageId);
    const confirmed = this.confirmed.get(entry.messageId);
    // Kirora's count of the whole inbox comes with every new entry but those at Connect.
    const { unreadCount } = data;
    const given = typeof unreadCount === 'number';
    if (this.incoming) {
      // As the new count has it. The answer to a change still unanswered is newer.
      if (confirmed) {
        confirmed.read = entry.read;
        confirmed.gone = false;
      }
      this.incoming.set(entry.messageId, entry);
      if (given) {
        this.setCount(unreadCount, ++this.lastChangeId);
        this.cameLive.set(entry.messageId, this.lastChangeId);
      }
      return;
    }
    const before = known ? unreadWeight(confirmed ?? known) : 0;
    this.confirm(entry.messageId, entry.read, ++this.lastChangeId);
    if (given) {
      this.setCount(unreadCount, this.lastChangeId);
    }
    if (known && known.revision >= entry.revision) {
      if (given) {
        this.changed();
      }
      return;
    }
    if (!given) {
      this.count += unreadWeight(entry) - before;
    }
    this.changeIds.set(entry.messageId, this.lastChangeId);
    this.entries.set(entry.messageId, entry);
    this.changed();
  }

  /** An `inboxState` event: entries read, unread or deleted, here or on another device. */
  state(data: Record<string, unknown>): void {
    const at = ++this.lastChangeId;
    const ids = Array.isArray(data.messageIds) ? data.messageIds : [];
    const change =
      data.deleted === true
        ? 'deleted'
        : typeof data.read === 'boolean'
          ? data.read
          : undefined;
    for (const messageId of ids) {
      if (typeof messageId !== 'string') {
        continue;
      }
      // A read change to one being deleted here leaves the deletion the latest: refused,
      // the entry comes back, read or unread as now confirmed.
      const entry = this.entries.get(messageId);
      if (change === 'deleted' || entry || this.incoming) {
        this.changeIds.set(messageId, at);
      }
      if (change === undefined) {
        continue;
      }
      if (change === 'deleted') {
        this.entries.delete(messageId);
        this.incoming?.delete(messageId);
        const confirmed = this.confirmed.get(messageId);
        if (confirmed) {
          confirmed.gone = true;
        }
      } else {
        if (entry) {
          entry.read = change;
        }
        this.confirm(messageId, change, at);
      }
      this.noteDuring(messageId, change);
      if (this.fetching && !this.entries.has(messageId)) {
        this.fetchChanges.set(messageId, change);
      }
    }
    if (typeof data.unreadCount === 'number') {
      this.setCount(data.unreadCount, at);
    }
    this.changed();
  }

  /** The entries not yet expired, newest first. */
  list(now = this.deps.now()): InboxEntry[] {
    return [...this.entries.values()]
      .filter(({ expiresAt }) => now === undefined || expiresAt > now)
      .sort((a, b) => b.sentAt - a.sentAt);
  }

  /** The entries as the site sees them, newest first. */
  messages(): InboxMessage[] {
    return this.list().map((entry) => toMessage(entry, this.deps.linkSchemes));
  }

  /**
   * What's held, to save or pass on; nothing before the first list, nor while a full
   * Connect's entries arrive, when the count is already the new list's.
   */
  snapshot(): InboxSnapshot | undefined {
    if (!this.loaded || this.incoming) {
      return undefined;
    }
    return {
      entries: [...this.entries.values()],
      unreadCount: this.unreadCount,
      settings: this.settings,
      nextCursor: this.nextCursor,
    };
  }

  /** Older entries exist than those held. */
  get hasMore(): boolean {
    return this.nextCursor !== null;
  }

  /**
   * `fetchNextInboxPage()`: the next older entries, added to those held. Nothing when
   * there are none; a call while one is under way waits for it. The count stays
   * Kirora's: older entries are already in it. Rejects when the call fails.
   */
  fetchNextPage(): Promise<void> {
    const cursor = this.nextCursor;
    if (cursor === null || this.incoming) {
      return Promise.resolve();
    }
    // Drawn once it's over: a page with nothing to show has the next one fetched.
    this.fetching ??= this.fetchPage(cursor)
      .finally(() => {
        this.fetching = undefined;
        this.fetchChanges.clear();
      })
      .then((added) => {
        if (added) {
          this.changed();
        }
      });
    return this.fetching;
  }

  /** Answers whether the page was added: not when a Connect replaced the list. */
  private async fetchPage(cursor: string): Promise<boolean> {
    const asked = this.lastChangeId;
    let next: unknown = null;
    const page = await this.deps.api.request<unknown[]>(
      'GET',
      `/inbox?limit=${PAGE_SIZE}&cursor=${encodeURIComponent(cursor)}`,
      {
        as: this.deps.user(),
        onMeta: (meta) => {
          next = (meta as { pagination?: { nextCursor?: unknown } } | undefined)
            ?.pagination?.nextCursor;
        },
      },
    );
    // A Connect since gave the newest entries again, and where older ones start: this
    // page may hold what has gone since.
    if (this.nextCursor !== cursor || this.incoming || this.connectedAt > asked) {
      return false;
    }
    this.nextCursor = typeof next === 'string' ? next : null;
    for (const data of Array.isArray(page) ? page : []) {
      const raw = Object(data) as Record<string, unknown>;
      const entry = checkInboxEntry(raw.delivery, raw.read, raw.deletable, this.deps.log);
      const change = entry && this.fetchChanges.get(entry.messageId);
      // What the stream already holds is as new as it gets.
      if (!entry || this.entries.has(entry.messageId) || change === 'deleted') {
        continue;
      }
      if (change !== undefined) {
        entry.read = change;
      } else {
        this.readWithAll(entry, asked);
      }
      this.entries.set(entry.messageId, entry);
    }
    return true;
  }

  /** `entry` is read too if a Mark all as read was made since it was asked for, at `asked`. */
  private readWithAll(entry: InboxEntry, asked: number): void {
    if (!entry.read && this.readAll && this.readAll.changeId > asked) {
      if (!this.readAll.answered) {
        this.claim([entry], this.readAll.changeId);
        this.readAll.held.push(entry);
      }
      entry.read = true;
    }
  }

  /** What another tab, or this one before a reload, held. */
  restore(snapshot: InboxSnapshot): void {
    this.countChangeId = ++this.lastChangeId;
    this.entries = new Map(snapshot.entries.map((entry) => [entry.messageId, entry]));
    this.count = snapshot.unreadCount;
    this.entries.forEach(({ messageId, read }) =>
      this.confirm(messageId, read, this.lastChangeId),
    );
    this.confirmed.forEach(
      (held, messageId) => (held.gone = !this.entries.has(messageId)),
    );
    this.settings = snapshot.settings;
    this.nextCursor = snapshot.nextCursor ?? null;
    this.loaded = true;
    this.changed();
  }

  has(messageId: string): boolean {
    return this.entries.has(messageId);
  }

  /**
   * Marks an entry read or unread, here at once and then with Kirora, whose answer holds
   * the count. The first read is also reported as its display (clause 15.2). Nothing for
   * an entry not held.
   */
  async markRead(messageId: string, read: boolean): Promise<void> {
    const entry = this.entries.get(messageId);
    if (!entry) {
      return;
    }
    const changed = entry.read !== read;
    const changeId = ++this.lastChangeId;
    const answered = this.claim([entry], changeId);
    if (changed) {
      entry.read = read;
      this.noteDuring(messageId, read);
      this.changed();
    }
    // Only the first read: one that arrived read, or is made unread, was read before.
    if (read && changed && !this.reported.has(messageId)) {
      this.deps.report({ messageId, revision: entry.revision, type: 'displayed' });
    }
    if (read || changed) {
      this.reported.add(messageId);
    }
    await this.change(
      changeId,
      () => this.call('PUT', `/inbox/${encodeURIComponent(messageId)}/read`, { read }),
      () => this.undo([messageId], changeId),
      () => {
        if (this.confirm(messageId, read, changeId)) {
          this.count += read ? -1 : 1;
        }
      },
      answered,
    );
  }

  /**
   * Notes the call `changeId` as the latest about `entries`, even one asking for what they
   * already show, and what they go back to if it's refused. Answers what to call once
   * it's answered.
   */
  private claim(entries: InboxEntry[], changeId: number): () => void {
    for (const { messageId, read, expiresAt } of entries) {
      const at = this.changeIds.get(messageId) ?? 0;
      const confirmed = this.confirmed.get(messageId) ?? {
        read,
        at,
        unanswered: 0,
        expiresAt,
      };
      this.changeIds.set(messageId, changeId);
      confirmed.unanswered++;
      this.confirmed.set(messageId, confirmed);
    }
    return () => {
      for (const { messageId } of entries) {
        const confirmed = this.confirmed.get(messageId);
        if (confirmed && --confirmed.unanswered === 0) {
          this.confirmed.delete(messageId);
        }
      }
    };
  }

  /**
   * Kirora holds an entry read or unread, as of `at`, unless heard since. Answers whether
   * that's a change.
   */
  private confirm(messageId: string, read: boolean, at: number): boolean {
    const confirmed = this.confirmed.get(messageId);
    if (!confirmed || at <= confirmed.at) {
      return false;
    }
    const changes = confirmed.read !== read && !confirmed.gone;
    confirmed.read = read;
    confirmed.at = at;
    return changes;
  }

  /**
   * Makes the change `changeId` with Kirora. Its answer's count holds only if it's the latest
   * change and no other is unanswered, and Kirora hasn't given one since: until then the
   * count kept here is as good. `done` notes that Kirora took it, and what that does to
   * the count; failed, it's undone, and the error thrown. `answered` runs either way, last.
   */
  private async change(
    changeId: number,
    send: () => Promise<{ unreadCount?: number } | undefined>,
    undo: () => void,
    done: () => void,
    answered: () => void,
  ): Promise<void> {
    this.latest = changeId;
    this.unanswered++;
    let answer: { unreadCount?: number } | undefined;
    try {
      answer = await this.inTurn(send);
    } catch (error) {
      undo();
      this.unanswered--;
      answered();
      throw error;
    }
    const settle = () => {
      done();
      this.unanswered--;
      answered();
    };
    if (this.incoming) {
      this.answeredEarly.push(settle);
      return;
    }
    const shown = this.unreadCount;
    settle();
    if (
      typeof answer?.unreadCount === 'number' &&
      changeId === this.latest &&
      !this.unanswered &&
      this.countChangeId < changeId
    ) {
      this.setCount(answer.unreadCount, changeId);
    }
    if (this.unreadCount !== shown) {
      this.changed();
    }
  }

  /**
   * Sends a change once those before it are answered, as Kirora keeps the last to arrive;
   * at once when there are none, so it goes even if the page does.
   */
  private inTurn<T>(send: () => Promise<T>): Promise<T> {
    const sent = new Promise<T>((resolve, reject) => {
      const take = (dropped?: boolean) => {
        if (dropped) {
          reject(new Error('signed out before it was sent'));
          return;
        }
        this.sending++;
        void send()
          .then(resolve, reject)
          .then(() => {
            if (--this.sending === 0) {
              this.waiting.shift()?.();
            }
          });
      };
      if (this.sending) {
        this.waiting.push(take);
      } else {
        take();
      }
    });
    this.allSent = Promise.allSettled([this.allSent, sent]);
    return sent;
  }

  /** The page may be closing: what waits its turn goes now, still in order. */
  sendWaiting(): void {
    this.waiting.splice(0).forEach((take) => take());
  }

  /** `logout()`: waits for the changes made until `deadline`, then drops those unsent. */
  async finish(deadline: number): Promise<void> {
    await settledBy(this.allSent, deadline);
    this.waiting.splice(0).forEach((take) => take(true));
  }

  /** Notes a change made while a full Connect's entries arrive, for `ready` to keep. */
  private noteDuring(messageId: string, change: boolean | 'deleted'): void {
    if (this.incoming) {
      this.connectChanges.set(messageId, change);
    }
  }

  /** Marks every entry read. */
  async markAllRead(): Promise<void> {
    const held = [...this.entries.values()];
    const changeId = ++this.lastChangeId;
    // Those already read here too: a call still unanswered may have made them so.
    const answered = this.claim(held, changeId);
    for (const entry of held) {
      if (!entry.read) {
        entry.read = true;
        this.noteDuring(entry.messageId, true);
      }
    }
    this.readingAll++;
    const readAll: NonNullable<Inbox['readAll']> = { changeId, held };
    this.readAll = readAll;
    this.changed();
    await this.change(
      changeId,
      () => this.call('POST', '/inbox/read-all'),
      () => {
        this.readingAll--;
        if (this.readAll === readAll) {
          this.readAll = undefined;
        }
        this.undo(
          held.map(({ messageId }) => messageId),
          changeId,
        );
      },
      () => {
        this.readingAll--;
        readAll.answered = true;
        this.confirmed.forEach((_, messageId) => this.confirm(messageId, true, changeId));
        // All that's left unread is what came after. A count Kirora gave since may have
        // been made before it marked them read.
        this.count = 0;
        this.confirmed.forEach((held) => (this.count += unreadWeight(held)));
        this.entries.forEach((entry, messageId) => {
          this.count += this.confirmed.has(messageId) ? 0 : unreadWeight(entry);
        });
      },
      answered,
    );
  }

  /**
   * The call `changeId` about these entries failed: each goes back to what Kirora last
   * confirmed, unless Kirora or a later call has set it since.
   */
  private undo(messageIds: string[], changeId: number): void {
    for (const messageId of messageIds) {
      const confirmed = this.confirmed.get(messageId);
      if (!confirmed || this.changeIds.get(messageId) !== changeId) {
        continue;
      }
      // What a full Connect brings is what Kirora holds: nothing to keep over it.
      this.connectChanges.delete(messageId);
      const entry = this.entries.get(messageId);
      if (entry) {
        entry.read = confirmed.read;
      }
    }
    this.changed();
  }

  /**
   * Deletes an entry, where the workspace allows it and it isn't transactional; Kirora
   * refuses otherwise, and the entry stays.
   */
  async remove(messageId: string): Promise<void> {
    // Gone from the list at once; back if Kirora refuses, unless it changed meanwhile.
    const entry = this.entries.get(messageId);
    const changeId = ++this.lastChangeId;
    const toldBefore = this.changeIds.get(messageId) ?? 0;
    const answered = this.claim(entry ? [entry] : [], changeId);
    const confirmed = this.confirmed.get(messageId);
    if (entry) {
      this.noteDuring(messageId, 'deleted');
      this.entries.delete(messageId);
      this.changed();
    }
    await this.change(
      changeId,
      () =>
        this.call('DELETE', `/inbox/${encodeURIComponent(messageId)}`).catch(
          (error: unknown) => {
            // Already deleted, perhaps on another device.
            if (isApiError(error) && error.status === 404) {
              return undefined;
            }
            throw error;
          },
        ),
      () => {
        if (!entry || !confirmed || confirmed.gone || this.entries.has(messageId)) {
          return;
        }
        if (confirmed.unanswered > 1 && confirmed.at <= toldBefore) {
          // Marked read or unread just before: that call's answer settles it.
          this.changeIds.set(messageId, toldBefore);
        } else {
          entry.read = confirmed.read;
        }
        this.entries.set(messageId, entry);
        this.connectChanges.delete(messageId);
        this.changed();
      },
      () => {
        const held = this.confirmed.get(messageId);
        if (held && !held.gone) {
          this.count -= unreadWeight(held);
          held.gone = true;
        }
      },
      answered,
    );
  }

  /**
   * The customer opened an entry, or one of its buttons (clause 5.6): it's read, the
   * click is reported, and its link opens under the rules of clause 9.2. True if the
   * customer is still on the site's page, which now shows what the link opens.
   */
  open(messageId: string, button?: 'primary' | 'secondary'): boolean {
    const entry = this.entries.get(messageId);
    if (!entry) {
      return false;
    }
    const url = button
      ? entry.buttons[button === 'primary' ? 0 : 1]?.url
      : entry.actionUrl;
    if (button && !url) {
      return false;
    }
    void this.markRead(messageId, true).catch((error: unknown) =>
      this.deps.log('debug', 'Could not mark an inbox entry read', error),
    );
    if (!url) {
      return false;
    }
    this.deps.report({
      messageId,
      revision: entry.revision,
      type: 'clicked',
      ...(button && { componentId: button }),
    });
    if (!mayOpen(url, this.deps.linkSchemes)) {
      this.deps.log('error', `Inbox link not opened: ${url}`);
      return false;
    }
    if (this.deps.openLink(url)) {
      return true;
    }
    // A link to a part of this page only scrolls to it.
    const [page, part] = url.split('#');
    const stays = part !== undefined && page === location.href.split('#')[0];
    this.deps.leave(url);
    return stays;
  }

  private call(
    method: 'PUT' | 'POST' | 'DELETE',
    path: string,
    body?: unknown,
  ): Promise<{ unreadCount?: number } | undefined> {
    // Kept alive, so a read made as a link opens isn't lost when the page goes.
    return this.deps.api.request(method, path, {
      body,
      as: this.deps.user(),
      keepalive: true,
    });
  }
}

/** An entry as the site sees it (the `InboxMessage` type). */
const toMessage = (entry: InboxEntry, linkSchemes: readonly string[]): InboxMessage => {
  // A site may put these in its own links: only those the SDK would open itself, never
  // `javascript:` or a scheme the site didn't list. Each keeps its place, the first being
  // the primary: a blocked one ends the list rather than move the next one up.
  const blocked = entry.buttons.findIndex(({ url }) => !mayOpen(url, linkSchemes));
  const buttons = blocked === -1 ? entry.buttons : entry.buttons.slice(0, blocked);
  return {
    messageId: entry.messageId,
    dispatchId: entry.dispatchId,
    title: entry.title,
    ...(entry.body !== undefined && { body: entry.body }),
    ...(entry.iconUrl !== undefined && { iconUrl: entry.iconUrl }),
    ...(entry.imageUrl !== undefined && { imageUrl: entry.imageUrl }),
    ...(entry.actionUrl !== undefined &&
      mayOpen(entry.actionUrl, linkSchemes) && { actionUrl: entry.actionUrl }),
    ...(buttons.length > 0 && { buttons: buttons.map((button) => ({ ...button })) }),
    sentAt: new Date(entry.sentAt).toISOString(),
    read: entry.read,
    // Entries saved before Kirora sent it can't be deleted until it does.
    deletable: entry.deletable === true,
  };
};
