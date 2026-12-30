// In-app messages and the inbox for whoever is here now: the user signed in, or a visitor.

import { isApiError, mayPass, retryAfterOf } from '../errors.js';
import type { SignedInUser } from '../identity/identity.js';
import { readJson } from '../storage/device-storage.js';
import { STORAGE_KEYS } from '../storage/keys.js';
import { base64UrlDecode } from '../utils/base64url.js';
import { Backoff, MAX_RETRY_MS, RETRY_MS } from '../utils/backoff.js';
import type { Inbox } from './inbox.js';
import { checkInboxTheme, type InboxTheme } from './inbox-theme.js';
import { InboxView } from './inbox-view.js';
import { tabStorage } from './cleanup.js';
import { InAppReports } from './reports.js';
import {
  dropWaiting,
  showWaiting,
  STREAM_WAIT_MS,
  waitForMessage,
  type WantedMessage,
} from './wanted.js';
import type { InAppDependencies } from './dependencies.js';
import { Session, type SessionHooks } from './session.js';

/**
 * In-app messages for the user signed in (the `inApp` option): one stream per user,
 * held by one tab and shared with the others, a Confirm before each message, and reports
 * of what the customer did.
 */
export class InApp {
  private session: Session | undefined;
  /** Kirora's inbox button and panel for the session's user. */
  private view: InboxView | undefined;
  /** `inboxTheme` or `setInboxTheme()`, as checked. */
  private inboxTheme: InboxTheme | undefined;
  private readonly reports: InAppReports;
  /** `pauseInApp()`: nothing new is confirmed or shown until `resumeInApp()` (14.9). */
  private paused = false;
  /**
   * Counts what overtakes a visitor token being asked for: a sign-in, consent withdrawn,
   * `destroy()`. An answer asked for before the latest is dropped.
   */
  private visitorAsks = 0;
  /** The ask Kirora hasn't answered yet: a second one would make a second visitor. */
  private askingVisitor: number | undefined;
  private visitorRetry: ReturnType<typeof setTimeout> | undefined;
  /** That retry waits as long as Kirora asked, which coming back online doesn't cut short. */
  private visitorKiroraWait = false;
  private readonly visitorBackoff = new Backoff(RETRY_MS, MAX_RETRY_MS);
  /** Campaigns to show on demand, asked for before a session started (see `waitForMessage`). */
  private wanted: WantedMessage[] = [];

  constructor(private readonly deps: InAppDependencies) {
    this.reports = new InAppReports(
      deps.api,
      deps.identity,
      deps.storage,
      STORAGE_KEYS.inAppReports(deps.api.namespace),
      deps.log,
      deps.trackingAllowed,
    );
  }

  /** `user` signed in: their stream opens. Another user's session ends first. */
  start(user: SignedInUser): void {
    this.overtakeVisitor();
    // A visitor who signs in: their session ends, their reports still go as them, and
    // the user's first connect brings what they saw (adopted with their token).
    if (this.session?.user.visitor) {
      this.endSession();
    }
    const session = this.session;
    // A stream stopped by a failed token starts again with the new sign-in.
    if (session?.user.subject === user.subject && !session.stopped) {
      session.user = user;
    } else {
      if (session?.user.subject === user.subject) {
        this.endSession();
      } else if (session) {
        void this.signOut(session.user.subject);
      }
      const visitorToken =
        this.deps.siteStorage.getItem(
          STORAGE_KEYS.visitorToken(this.deps.api.namespace),
        ) ?? undefined;
      // What they did on an earlier page still goes as the visitor they were there.
      if (visitorToken && !this.reports.visitor && this.deps.trackingAllowed()) {
        this.reports.visitor = visitorOf(visitorToken);
      }
      this.session = new Session(
        user,
        this.deps,
        {
          ...this.hooks,
          inboxChanged: () => {
            this.drawInbox((view) => view.update());
            this.deps.inboxChanged();
          },
        },
        this.reports,
        visitorToken,
      );
      this.session.paused = this.paused;
      this.view = new InboxView(
        this.session.inbox,
        this.deps.inboxButton,
        this.deps.log,
        this.deps.colorMode,
      );
      this.drawInbox((view) => view.setTheme(this.inboxTheme));
      // What the session restored from before a reload was told before it was reachable
      // here: the site's listeners hear it now.
      this.deps.inboxChanged();
      this.showWanted();
    }
    this.reports.send();
  }

  /**
   * Shows a live campaign's message now, if the business set it to show on demand
   * (correction 16). Nothing happens while paused; before a session starts, it shows once
   * one does. Rejects with Kirora's error, such as 404 for a campaign not on demand.
   */
  showMessage(
    campaignId: string,
    subject?: string,
    until = Date.now() + STREAM_WAIT_MS,
  ): Promise<void> {
    if (this.paused) {
      return Promise.resolve();
    }
    if (!this.session) {
      return waitForMessage(this.wanted, campaignId, subject, until);
    }
    // Asked for one user, and another is signed in now: nothing is asked.
    if (subject !== undefined && this.session.user.subject !== subject) {
      return Promise.resolve();
    }
    return this.session.showNow('/in-app/show', { campaignId }, until);
  }

  /** A session started: what was asked for before it shows now. */
  private showWanted(): void {
    showWaiting(this.wanted, this);
  }

  /** What any session tells this. A visitor has no inbox to draw. */
  private readonly hooks: SessionHooks = {
    inboxChanged: () => undefined,
    turnedOff: () => {
      this.endSession();
      this.deps.inboxChanged();
    },
    consentGone: () => this.trackingWithdrawn(),
  };

  /**
   * The user signs out: the stream closes, the message on screen goes, and their held
   * deliveries and unsent reports are forgotten (clause 17.5). With a `deadline`,
   * settles once the inbox changes they made are sent, or dropped then.
   */
  signOut(subject: string, deadline?: number): Promise<void> | undefined {
    let sent: Promise<void> | undefined;
    // Not a newer sign-in's session, which outlives an earlier user's logout().
    if (this.session?.user.subject === subject) {
      // Who they were before signing in goes with them: the next visitor isn't them.
      this.session.forgetVisitor();
      sent = deadline === undefined ? undefined : this.session.inbox.finish(deadline);
      this.endSession();
    }
    this.reports.forget(subject);
    forgetSaved(this.deps.api.namespace, subject);
    this.deps.inboxChanged();
    return sent;
  }

  /** `destroy()`: closes the stream and takes the message off screen, keeping reports. */
  destroy(): void {
    // Nothing will show: what waits resolves.
    dropWaiting(this.wanted);
    this.overtakeVisitor();
    this.endSession();
    this.reports.stop();
  }

  private endSession(): void {
    this.session?.end();
    this.session = undefined;
    this.view?.destroy();
    this.view = undefined;
  }

  /** Online again or back on the page: reconnects and sends without waiting out a backoff. */
  retryNow(): void {
    this.session?.retryNow();
    if (this.visitorRetry !== undefined && !this.visitorKiroraWait) {
      void this.startVisitor();
    }
    this.reports.send(true);
  }

  /** A visitor token still being asked for, or to be asked for again, is out of date. */
  private overtakeVisitor(): void {
    this.visitorAsks++;
    clearTimeout(this.visitorRetry);
    this.visitorRetry = undefined;
  }

  /**
   * Tracking consent was withdrawn: unsent displays and clicks are forgotten, and a
   * visitor's token, which needs consent, goes with their session.
   */
  trackingWithdrawn(): void {
    this.overtakeVisitor();
    this.reports.forgetTracking();
    // A visitor's token needs consent: what still waits to go with it is forgotten.
    this.reports.forgetVisitor();
    if (this.session?.user.visitor) {
      this.endSession();
    }
    // Nor is one handed over to a user who has just signed in: only a stored one is.
    const { siteStorage, api } = this.deps;
    siteStorage.removeItem(STORAGE_KEYS.visitorToken(api.namespace));
    siteStorage.removeItem(STORAGE_KEYS.visited(api.namespace));
  }

  /**
   * A website visitor not signed in, once they've consented (`inApp: { visitors: true }`):
   * their token, renewed when held, and their stream. Nothing when someone is signed in,
   * or the plan has no visitors (not asked again in this browser session). Tried again
   * later when Kirora can't be reached.
   */
  async startVisitor(): Promise<void> {
    if (
      (this.session && !this.session.user.visitor) ||
      // Being asked already.
      this.askingVisitor === this.visitorAsks ||
      // Withdrawn since, perhaps in another tab.
      !this.deps.trackingAllowed()
    ) {
      return;
    }
    const { namespace } = this.deps.api;
    const unavailableKey = STORAGE_KEYS.visitorsUnavailable(namespace);
    if (tabStorage()?.getItem(unavailableKey)) {
      return;
    }
    const tokenKey = STORAGE_KEYS.visitorToken(namespace);
    const held = this.deps.siteStorage.getItem(tokenKey) ?? undefined;
    this.overtakeVisitor();
    const ask = (this.askingVisitor = this.visitorAsks);
    let answer: { visitorToken: string; expiresAt: string } | undefined;
    try {
      answer = await this.deps.api.requestWithClientKey('POST', '/visitors', {
        body: held ? { visitorToken: held } : {},
      });
    } catch (error) {
      const again = mayPass(error);
      // Not on the workspace's plan, or in-app is off.
      const off = !again && isApiError(error) && error.status === 403;
      this.deps.log(
        off ? 'debug' : 'error',
        `No visitor token; ${again ? 'trying again later' : 'waiting for sign-in'}`,
        error,
      );
      if (off) {
        try {
          tabStorage()?.setItem(unavailableKey, '1');
        } catch {
          // Unavailable: asked again on the next page.
        }
      }
      if (again && ask === this.visitorAsks) {
        const kiroraWait = retryAfterOf(error);
        this.visitorKiroraWait = kiroraWait > 0;
        this.visitorRetry = setTimeout(() => {
          this.visitorRetry = undefined;
          void this.startVisitor();
        }, this.visitorBackoff.nextWait(kiroraWait));
      }
      return;
    } finally {
      if (this.askingVisitor === ask) {
        this.askingVisitor = undefined;
      }
    }
    this.visitorBackoff.reset();
    // Signed in, consent withdrawn or destroyed meanwhile: the answer is out of date.
    if (!answer || ask !== this.visitorAsks) {
      return;
    }
    this.deps.siteStorage.setItem(tokenKey, answer.visitorToken);
    const user = visitorOf(answer.visitorToken, Date.parse(answer.expiresAt));
    this.reports.visitor = user;
    if (this.session?.user.subject === user.subject && !this.session.stopped) {
      this.session.user = user;
      return;
    }
    this.endSession();
    // No inbox for visitors: it's for signed-in users.
    this.session = new Session(user, this.deps, this.hooks, this.reports);
    this.session.paused = this.paused;
    this.showWanted();
    this.reports.send();
  }

  /** The page was hidden and may be closing: reports just made are stored at once. */
  hidden(): void {
    this.reports.storeNow();
    this.session?.timing.save();
    this.session?.inbox.sendWaiting();
  }

  /** The site recorded an event, which may start a waiting message (clause 4.5). */
  eventTracked(name: string, properties: Record<string, unknown>): void {
    this.session?.eventTracked(name, properties);
  }

  /** The page changed or was shown again: a waiting message may now be shown. */
  evaluate(): void {
    this.session?.evaluate();
  }

  /** The signed-in user's inbox; none for a visitor, whose token can't use one. */
  get inbox(): Inbox | undefined {
    return this.session?.user.visitor ? undefined : this.session?.inbox;
  }

  /** Opens or closes Kirora's inbox panel, for the signed-in user. */
  showInbox(open: boolean): void {
    this.drawInbox((view) => view.show(open));
  }

  /** `inboxTheme` and `setInboxTheme()`: an inbox on the page is drawn again at once. */
  setInboxTheme(theme: unknown): void {
    this.inboxTheme = checkInboxTheme(theme, this.deps.log);
    this.drawInbox((view) => view.setTheme(this.inboxTheme));
  }

  /** A failure drawing the inbox is logged: the inbox and the stream go on. */
  private drawInbox(draw: (view: InboxView) => void): void {
    try {
      if (this.view) {
        draw(this.view);
      }
    } catch (error) {
      this.deps.log('error', 'Could not draw the inbox', error);
    }
  }

  /** Pauses or resumes messages: a message on screen stays, and messages keep arriving. */
  setPaused(paused: boolean): void {
    this.paused = paused;
    if (this.session) {
      this.session.paused = paused;
      this.session.evaluate();
    }
  }
}

/** The visitor `token` is for, as a user the API can send as. */
const visitorOf = (token: string, expiresAt?: number): SignedInUser => ({
  token,
  expiresAt,
  subject: `visitor:${visitorIdOf(token)}`,
  tokenSubject: null,
  visitor: true,
});

/** The visitor's id from their token's claims, unverified: it only names the session. */
function visitorIdOf(token: string): string {
  try {
    const claims = JSON.parse(base64UrlDecode(token.split('.')[1]!)) as { vid?: unknown };
    return typeof claims.vid === 'string' ? claims.vid : token.slice(-16);
  } catch {
    return token.slice(-16);
  }
}
/** Removes the messages a tab saved for `subject`, if they're the ones saved. */
function forgetSaved(namespace: string, subject: string): void {
  const store = tabStorage();
  const key = STORAGE_KEYS.inAppState(namespace);
  if (
    store &&
    (readJson(store, key) as { subject?: string } | null)?.subject === subject
  ) {
    store.removeItem(key);
  }
}
