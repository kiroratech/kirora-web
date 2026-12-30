import type { ClientApi } from '../api/client-api.js';
import { isApiError, isTokenRefusal, isUserTokenError, retryAfterOf } from '../errors.js';
import type { Identity, SignedInUser } from '../identity/identity.js';
import { type KeyValueStorage, readJson } from '../storage/device-storage.js';
import type { Log } from '../utils/log.js';
import { Backoff, MAX_RETRY_MS, RETRY_MS } from '../utils/backoff.js';
import { CrossTabWriter } from '../storage/cross-tab-writer.js';
import type { Answer } from './questions.js';
import { isTracking } from './cleanup.js';

/** A report object (Message Format clause 15.1). */
export type Report = {
  reportId: string;
  messageId: string;
  displayId?: string;
  revision: number;
  type:
    | 'displayed'
    | 'stepViewed'
    | 'clicked'
    | 'answered'
    | 'completed'
    | 'videoStarted'
    | 'videoCompleted'
    | 'dismissed'
    | 'failed'
    | 'unsupported';
  occurredAt: string;
  stepId?: string;
  componentId?: string;
  /** The answers that count, by question (clauses 10.1 and 15.1). */
  answers?: Record<string, Answer>;
  reason?: string;
  feature?: string;
};

/** A report as made, before it's given an id and a time. */
export type NewReport = Omit<Report, 'reportId' | 'occurredAt'>;

/**
 * A report waiting on the device, with the user it belongs to. `own`: a click that saves a
 * choice to the contact, which is the contact's own entry.
 */
type WaitingReport = { owner: string; report: Report; own?: true };

/** Most reports in one call (`POST /in-app/reports`). */
const MAX_BATCH_SIZE = 100;
/**
 * Most reports kept waiting. Beyond this, the oldest of what the customer saw or did go
 * first; their answers are never dropped to make room.
 */
const MAX_WAITING = 500;
/**
 * How long a report waits to be sent: Kirora knows a report's key for 30 days (format
 * 15.4), so an older one could be counted twice. It also ends a signed-out user's or a
 * departed visitor's answers kept on a shared browser.
 */
const MAX_AGE_MS = 30 * 86_400_000;

/**
 * In-app reports, kept on the device until Kirora answers for them (clause 15.4): those
 * its answer lists are recorded, and those it leaves out were malformed, so neither is
 * sent again. Sent as the user they belong to, never another.
 */
export class InAppReports {
  private sending: Promise<void> | undefined;
  /** A send was asked for during one: run when it ends (e.g. for a new user's reports). */
  private sendAgain = false;
  private readonly backoff = new Backoff(RETRY_MS, MAX_RETRY_MS);
  private retry: ReturnType<typeof setTimeout> | undefined;
  /** After a failure, no send before this; nor, when Kirora set a Retry-After, before
   * `kiroraWaitUntil`, even when asked to send at once. */
  private waitUntil = 0;
  private kiroraWaitUntil = 0;
  /** The call under way, cancelled when tracking consent is withdrawn. */
  private request: AbortController | undefined;
  private stopped = false;
  /** Makes every tab's changes to the stored reports in turn (as the event queue's). */
  private readonly writer: CrossTabWriter;
  /** Reports added this tick, not yet stored: they're stored together, in one write. */
  private unstored: WaitingReport[] = [];

  constructor(
    private readonly api: ClientApi,
    private readonly identity: Identity,
    private readonly storage: KeyValueStorage,
    private readonly key: string,
    private readonly log: Log,
    /** Whether tracking consent allows `displayed` and `clicked` reports now. */
    private readonly trackingAllowed: () => boolean,
  ) {
    this.writer = new CrossTabWriter(storage, key);
  }

  /**
   * The website visitor last given a token: their reports go with it, before and after
   * they sign in, since the signed-in user's token can't send another's.
   */
  visitor: SignedInUser | undefined;

  /** Keeps `report` for `user` and sends it. */
  add(user: SignedInUser, report: Report, own = false): void {
    this.unstored.push({ owner: user.subject, report, ...(own && { own }) });
    if (this.unstored.length === 1) {
      void this.change((waiting) => this.withAdding(waiting)).then(() => this.send());
    }
  }

  /**
   * Stores the reports just added at once, without waiting for the other tabs: the page
   * is being hidden or left, and may be gone before the lock is granted.
   */
  storeNow(): void {
    if (this.unstored.length === 0) {
      return;
    }
    try {
      this.writer.immediately(() => this.write(this.withAdding(this.read())));
    } catch (error) {
      this.log('debug', 'In-app reports not stored', error);
    }
  }

  /** `waiting` with the reports just added, which are then no longer waiting to be. */
  private withAdding(waiting: WaitingReport[]): WaitingReport[] {
    const all = [...waiting, ...this.unstored];
    this.unstored = [];
    let over = all.length - MAX_WAITING;
    return over > 0
      ? all.filter(({ report, own }) => !isTracking(report, own) || over-- <= 0)
      : all;
  }

  /**
   * Sends what waits for the user signed in now, unless a send is under way or waiting
   * after a failure. `now`: without waiting for the failure's backoff, as when the
   * device comes back online, but still after any wait Kirora asked for.
   */
  send(now = false): void {
    if (this.stopped || Date.now() < (now ? this.kiroraWaitUntil : this.waitUntil)) {
      return;
    }
    if (this.sending) {
      this.sendAgain = true;
      return;
    }
    clearTimeout(this.retry);
    this.sending = this.sendAll()
      .catch((error: unknown) =>
        this.log('error', 'In-app reports could not be sent', error),
      )
      .finally(() => {
        this.sending = undefined;
        if (this.sendAgain) {
          this.sendAgain = false;
          this.send();
        }
      });
  }

  /** Forgets every report of `subject`: they're the outgoing user's. */
  forget(subject: string): void {
    void this.change((waiting) => waiting.filter(({ owner }) => owner !== subject));
  }

  /** Forgets the visitor's reports, unsent: their token goes with tracking consent. */
  forgetVisitor(): void {
    if (this.visitor) {
      this.forget(this.visitor.subject);
      this.visitor = undefined;
    }
  }

  /** Forgets what the customer saw or did, unsent: tracking consent was withdrawn. */
  forgetTracking(): void {
    // A call that may hold some is cancelled, and the rest sent again without them.
    this.request?.abort();
    void this.change((waiting) =>
      waiting.filter(({ report, own }) => !isTracking(report, own)),
    );
  }

  /** Stops sending, keeping what waits. */
  stop(): void {
    this.stopped = true;
    clearTimeout(this.retry);
  }

  /** Sends the visitor's reports, then the signed-in user's, each with their own token. */
  private async sendAll(): Promise<void> {
    for (const user of [this.visitor, this.identity.owner]) {
      if (user && !(await this.sendAllOf(user))) {
        return;
      }
    }
    this.backoff.reset();
    this.waitUntil = this.kiroraWaitUntil = 0;
  }

  /** Whether `user` may still send: the visitor of now, or the user signed in now. */
  private canSend(user: SignedInUser): boolean {
    return user === this.visitor || user === this.identity.owner;
  }

  /** Sends every report waiting for `user`; false if one failed and a retry waits. */
  private async sendAllOf(user: SignedInUser): Promise<boolean> {
    // Answered in this send: never sent twice, even if storage didn't drop them.
    const answered = new Set<string>();
    let most = MAX_BATCH_SIZE;
    for (;;) {
      const tracking = this.trackingAllowed();
      const batch = this.read()
        .filter(
          ({ owner, report, own }) =>
            owner === user.subject &&
            !answered.has(report.reportId) &&
            // Kept from before consent was withdrawn, and not forgotten then.
            (!isTracking(report, own) || tracking),
        )
        .slice(0, most)
        .map(({ report }) => report);
      if (batch.length === 0 || this.stopped || !this.canSend(user)) {
        return !this.stopped;
      }
      const request = (this.request = new AbortController());
      try {
        await this.api.request('POST', '/in-app/reports', {
          body: () => {
            // Another tab may have withdrawn consent while the token was waited for, which
            // clears what needs it, and may have given it again: cancelled, and put
            // together again from what still waits.
            const waiting = new Set(this.read().map(({ report }) => report.reportId));
            if (
              (tracking && !this.trackingAllowed()) ||
              !batch.every(({ reportId }) => waiting.has(reportId))
            ) {
              request.abort();
            }
            return { reports: batch };
          },
          as: user,
          signal: request.signal,
        });
      } catch (error) {
        if (request.signal.aborted) {
          continue;
        }
        // Too large: sent in halves, and one too large by itself goes, or it would hold
        // back every report after it.
        if (isApiError(error) && error.status === 413) {
          if (batch.length > 1) {
            most = Math.ceil(batch.length / 2);
          } else {
            this.log('error', 'An in-app report was dropped: too large to send', error);
            await this.settle(batch, answered);
            most = MAX_BATCH_SIZE;
          }
          continue;
        }
        // A visitor's token refused can't be renewed: their reports can't go.
        if (user.visitor && isTokenRefusal(error)) {
          this.forgetVisitor();
          return true;
        }
        // The user's token failed: the app hears of it. With one refused, the reports wait
        // for the next sign-in; the app may answer when it's asked for one again.
        const refused = isTokenRefusal(error);
        if (!user.visitor && (refused || isUserTokenError(error))) {
          this.identity.authFailed(user, refused ? 'refused' : 'fetch_failed');
          if (refused) {
            return false;
          }
        }
        this.log('debug', 'In-app reports not sent; trying again later', error);
        const kiroraWait = retryAfterOf(error);
        const delay = this.backoff.nextWait(kiroraWait);
        this.waitUntil = Date.now() + delay;
        this.kiroraWaitUntil = kiroraWait ? this.waitUntil : 0;
        this.retry = setTimeout(() => {
          this.waitUntil = this.kiroraWaitUntil = 0;
          this.send();
        }, delay);
        return false;
      } finally {
        this.request = undefined;
      }
      // Recorded, or malformed: either way, never sent again.
      await this.settle(batch, answered);
    }
  }

  /** Notes `batch` in `answered` and forgets it: none of it is sent again. */
  private async settle(batch: Report[], answered: Set<string>): Promise<void> {
    batch.forEach(({ reportId }) => answered.add(reportId));
    await this.change((waiting) =>
      waiting.filter(({ report }) => !answered.has(report.reportId)),
    );
  }

  /** Changes the stored reports in turn with other tabs, so none overwrites another's. */
  private async change(
    update: (waiting: WaitingReport[]) => WaitingReport[],
  ): Promise<void> {
    try {
      await this.writer.exclusively(() => this.write(update(this.read())));
    } catch (error) {
      this.log('debug', 'In-app reports not stored', error);
    }
  }

  /**
   * The stored reports, skipping any unreadable or too old one rather than losing them
   * all.
   */
  private read(): WaitingReport[] {
    const waiting = readJson(this.storage, this.key);
    const oldest = Date.now() - MAX_AGE_MS;
    return Array.isArray(waiting)
      ? (waiting as Partial<WaitingReport>[]).filter(
          (entry): entry is WaitingReport =>
            typeof entry?.owner === 'string' &&
            typeof entry.report?.reportId === 'string' &&
            Date.parse(entry.report.occurredAt) > oldest,
        )
      : [];
  }

  private write(waiting: WaitingReport[]): void {
    this.writer.wrote();
    if (waiting.length === 0) {
      this.storage.removeItem(this.key);
    } else {
      this.storage.setItem(this.key, JSON.stringify(waiting));
    }
  }
}
