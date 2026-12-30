import { holdSignedIn } from './identity/signed-in-elsewhere.js';
import { ClientApi } from './api/client-api.js';
import { asKiroraError, isTokenRefusal, KiroraError, UserTokenError } from './errors.js';
import { EventDelivery } from './events/event-delivery.js';
import { EventQueue, type QueuedEvent } from './events/event-queue.js';
import { Identity, isUnnamedSubject, type SignedInUser } from './identity/identity.js';
import {
  UnfinishedLogouts,
  type UnfinishedLogout,
} from './identity/unfinished-logouts.js';
import { ColorMode } from './in-app/color-mode.js';
import { LazyInApp } from './in-app/lazy.js';
import { STREAM_WAIT_MS } from './in-app/wanted.js';
import { NotificationTaps } from './push/notification-taps.js';
import { WebPush } from './push/web-push.js';
import { deviceStorage, type KeyValueStorage } from './storage/device-storage.js';
import { STORAGE_KEYS } from './storage/keys.js';
import { siteStorage } from './storage/site-storage.js';
import { cleanInApp, type CleanupReason } from './in-app/cleanup.js';
import { TrackingConsent } from './tracking/consent.js';
import {
  deviceSecret,
  installationId,
  type DeviceSecret,
} from './tracking/installation-id.js';
import {
  eventTime,
  PAGE_VIEWED_EVENT,
  pageContext,
  watchNavigation,
  watchPageViews,
} from './tracking/page-context.js';
import { watchPageLifecycle } from './tracking/page-lifecycle.js';
import { afterTracking, whileTracking } from './tracking/after-tracking.js';
import { SESSION_KEEPALIVE_MS } from './tracking/session.js';
import { Tracker } from './tracking/tracker.js';
import type {
  EventProperties,
  KiroraOptions,
  InAppListener,
  InboxListener,
  ColorScheme,
  KiroraInboxTheme,
  InboxMessage,
  NotificationClickListener,
  PushPermission,
  PushStatus,
} from './types.js';
import { logger, type Log } from './utils/log.js';
import { settledBy } from './utils/timeout.js';
import { uuid } from './utils/uuid.js';

/** A signed-in tab sends within minutes, so its events never wait this long. */
const ORPHAN_EVENT_AGE_MS = 24 * 60 * 60_000;
/** logout() returns within this, whatever the network or the app's token route does. */
const LOGOUT_DEADLINE_MS = 5_000;

/** The events waiting from before sign-in, as `EventQueue.unboundKeys()` notes them. */
type WaitingKeys = Awaited<ReturnType<EventQueue['unboundKeys']>>;

/** A logout() of this client, and the events that waited from before sign-in at its call. */
type LogoutUnderWay = { logout: UnfinishedLogout; waitingBefore: Promise<WaitingKeys> };

/** What's noted when the queue can't be read: nothing to drop. */
const NONE_WAITING: WaitingKeys = { all: new Set(), borrowed: new Set() };

/**
 * The Kirora browser client. Create one for the whole site. Nothing is sent until
 * `identify()`: events tracked before that wait on the device and go as the user who
 * signs in. A failing Kirora never throws from `track()` or breaks the page.
 */
export class Kirora {
  private readonly identity: Identity;
  private readonly api: ClientApi;
  private readonly log: Log;
  private readonly colorMode: ColorMode;
  /** Shared across subdomains, so `www.` and `app.` see the same device and session. */
  private readonly siteStorage: KeyValueStorage;
  private readonly unfinishedLogouts: UnfinishedLogouts;
  /** This client's logout() calls not done yet, by their number (see `signInCalls`). */
  private readonly logoutsUnderWay = new Map<number, LogoutUnderWay>();
  /** Ids of the logouts this client is finishing: its own, and those of closed pages. */
  private readonly logoutsHandledHere = new Set<string>();
  private readonly queue: EventQueue;
  private readonly delivery: EventDelivery;
  private readonly consent: TrackingConsent;
  private readonly tracker: Tracker;
  private readonly push: WebPush;
  private readonly taps: NotificationTaps;
  /** In-app messages, unless `inApp` is `false`, in a browser. */
  private readonly inApp: LazyInApp | undefined;
  /** `inApp: { visitors: true }`: messages for visitors before they sign in. */
  private readonly visitorsWanted: boolean;
  private readonly inAppListeners = new Set<InAppListener>();
  private readonly inboxListeners = new Set<InboxListener>();
  /** Where `device.id` is kept, per workspace. */
  private readonly installationIdKey: string;
  /** Goes with the device id: made and forgotten with it (see `deviceSecret`). */
  private readonly deviceSecret: DeviceSecret;
  private destroyed = false;
  /** Settles once every identify() and logout() called so far has. */
  private signIns: Promise<void> = Promise.resolve();
  /** How many of them haven't settled yet. */
  private signingIn = 0;
  /** Numbers identify() and logout() calls, so an inbox change knows which came before it. */
  private signInCalls = 0;
  /** Inbox changes waiting for the calls before them to settle, in order. */
  private readonly inboxChanges: { call: number; make: () => void }[] = [];
  /** Numbers openInbox() and closeInbox() calls: the latest wins. */
  private inboxPanelCalls = 0;
  /** Cleans in-app storage, whether in-app is on or off, its code loaded or not. */
  private readonly cleanInApp: (keep: CleanupReason) => void;
  /** A check whether to start a visitor is due (see `startVisitorIfAllowed`). */
  private waitingForVisitor = false;
  /** Undoes what the constructor started: listeners and timers. */
  private readonly stopWatching: (() => void)[] = [];

  constructor(given: KiroraOptions) {
    // Plain JavaScript can pass anything, and a bad setting mustn't break the page.
    const options = typeof given === 'object' && given ? given : ({} as KiroraOptions);
    this.log = logger(options.logLevel);
    this.colorMode = new ColorMode(options.colorScheme, this.log);
    if (
      typeof options.clientKey !== 'string' ||
      !options.clientKey.startsWith('kirora_pk_')
    ) {
      this.log('error', 'clientKey should be your client key, kirora_pk_…');
    }
    this.identity = new Identity(
      options.fetchUserToken,
      this.guarded(options.onAuthenticationFailed, 'onAuthenticationFailed'),
      // Called once a user signs in, when the API (built next) has its namespace.
      (subject) => holdSignedIn(this.api.namespace, subject),
    );
    this.api = new ClientApi(options, this.identity);
    // Logged rather than thrown, so a bad setting can't break the page. Nothing is sent.
    if (this.api.urlProblem) {
      this.log('error', this.api.urlProblem);
    }
    const storage = deviceStorage((error) =>
      this.log(
        'error',
        "Can't save to localStorage: events are lost on reload, and saved tracking " +
          'consent needs setTrackingConsent(true) again',
        error,
      ),
    );
    this.siteStorage = siteStorage(storage);
    const { namespace } = this.api;
    this.installationIdKey = STORAGE_KEYS.installationId(namespace);
    this.queue = new EventQueue(storage, namespace);
    this.consent = new TrackingConsent(
      storage,
      namespace,
      options.requireTrackingConsent === true,
      this.log,
    );
    // Server rendering has no localStorage to read, and tracks nothing anyway.
    if (!storage.readable && typeof document !== 'undefined') {
      this.log(
        'error',
        "Can't read localStorage, so a refusal saved there can't be seen: nothing is " +
          'tracked until setTrackingConsent(true)',
      );
    }
    this.delivery = new EventDelivery(
      this.api,
      this.identity,
      this.queue,
      this.consent,
      this.log,
    );
    const deviceId = () => installationId(this.siteStorage, this.installationIdKey);
    const isLoggingOut = () => this.logoutsUnderWay.has(this.signInCalls);
    this.tracker = new Tracker({
      identity: this.identity,
      queue: this.queue,
      delivery: this.delivery,
      consent: this.consent,
      siteStorage: this.siteStorage,
      sessionKey: STORAGE_KEYS.session(namespace),
      deviceId,
      isLoggingOut,
      trackSessions: options.trackSessions !== false,
      beforeSend:
        typeof options.beforeSend === 'function' ? options.beforeSend : undefined,
      log: this.log,
    });
    this.deviceSecret = deviceSecret(storage, STORAGE_KEYS.deviceSecret(namespace));
    this.push = new WebPush(
      this.api,
      this.identity,
      storage,
      options.push === true ? {} : options.push,
      deviceId,
      this.deviceSecret,
      isLoggingOut,
      this.log,
    );
    this.taps = new NotificationTaps(this.log);
    this.cleanInApp = (keep) => cleanInApp(storage, this.siteStorage, namespace, keep);
    if (options.inApp !== false && typeof document !== 'undefined') {
      this.inApp = this.createInApp(options, storage);
    } else {
      // In-app off here: nothing of it is kept but answers still to be sent.
      this.cleanInApp({ inAppOff: true });
    }
    // What's stored from before the visitor refused, e.g. before consent was required.
    if (this.consent.refused) {
      this.forgetTracking();
    }
    // A detachment an earlier page left still being retried carries on.
    this.push.resumePendingDetach();
    void this.push.finishTurningOff();

    this.unfinishedLogouts = new UnfinishedLogouts(storage, namespace);
    this.finishLogouts();

    // Server rendering: nothing to watch, and nothing happens until identify().
    if (typeof document !== 'undefined') {
      this.watchPage(options);
    }
    this.visitorsWanted =
      typeof options.inApp === 'object' && options.inApp?.visitors === true;
    this.startVisitorIfAllowed();
  }

  /**
   * A website visitor not signed in sees in-app messages once they've said yes to
   * tracking (`setTrackingConsent(true)`), when the site asks for it. Not while an
   * `identify()` or `logout()` is under way, or about to be called as the page starts: a
   * customer signing in would be made a new visitor on each page.
   */
  private startVisitorIfAllowed(): void {
    if (!this.visitorsWanted || this.waitingForVisitor) {
      return;
    }
    this.waitingForVisitor = true;
    setTimeout(() => {
      void this.signInsSettled().then(() => {
        this.waitingForVisitor = false;
        if (!this.destroyed && !this.identity.user && this.consent.granted) {
          this.inApp?.startVisitor();
        }
      });
    });
  }

  /** Starts what a page in the browser needs: its session, taps, page views and lifecycle. */
  private watchPage(options: KiroraOptions): void {
    // Loading the page counts as activity, so it can start a session.
    this.tracker.noteActivity();

    const stopTaps = this.push.watchTaps(this.taps);
    if (stopTaps) {
      this.stopWatching.push(stopTaps);
    }
    if (options.trackPageViews) {
      this.stopWatching.push(watchPageViews(() => this.trackPageView()));
    }
    // A message waiting for another page may be shown on this one.
    const { inApp } = this;
    if (inApp) {
      // Deferred, so the address has changed by then.
      this.stopWatching.push(watchNavigation(() => setTimeout(() => inApp.evaluate())));
    }

    // Hiding is the last chance to send before the tab closes; back online or back on
    // the page, there's no need to wait out our backoffs.
    const sendNow = () => {
      void this.delivery.flush();
    };
    const retryNow = () => {
      sendNow();
      this.inApp?.retryNow();
    };
    const handlers = {
      onHidden: () => {
        sendNow();
        this.inApp?.hidden();
      },
      // Also the time to retry a push registration that failed, as it does offline.
      onOnline: () => {
        retryNow();
        const user = this.identity.owner;
        if (!user) {
          return;
        }
        this.push.retryFailedRegistration().catch((error: unknown) => {
          this.log('error', 'Push registration failed', error);
          // Reported as event delivery reports it.
          if (error instanceof UserTokenError) {
            this.identity.authFailed(user, 'fetch_failed');
          } else if (isTokenRefusal(error)) {
            this.identity.authFailed(user, 'refused');
          }
        });
      },
      // Returning is activity, and time on a visible page never ends a visit. Also the
      // time to send an event too large to go while the page was hidden. A token that
      // expired while the tab was hidden, its timer held back, is replaced before
      // anything is sent with it.
      onReturn: () => {
        this.tracker.noteActivity();
        this.identity.refreshIfDue();
        retryNow();
      },
      whileVisible: () => this.tracker.keepSessionAlive(),
    };
    this.stopWatching.push(watchPageLifecycle(handlers, SESSION_KEEPALIVE_MS));
  }

  /**
   * The app's `callback`, if it is one, made safe to call from the SDK's own work: what
   * it throws is logged, never passed on.
   */
  private guarded<Args extends unknown[]>(
    callback: ((...args: Args) => void) | undefined,
    name: string,
  ): ((...args: Args) => void) | undefined {
    if (typeof callback !== 'function') {
      return undefined;
    }
    return (...args) => {
      try {
        callback(...args);
      } catch (error) {
        this.log('error', `Error in ${name}`, error);
      }
    };
  }

  /**
   * Sets the signed-in user and starts sending their queued events. Call it on every
   * page load where they're signed in. Without a token, it asks `fetchUserToken` for one.
   * If identify() is called again before a token arrives, the latest call wins. Rejects
   * with a `KiroraError`: `UserTokenError` when `fetchUserToken` fails, a 401
   * `KiroraApiError` if Kirora refuses the token while registering this browser for push
   * (refused only while sending events, it's `onAuthenticationFailed`'s: each refusal is
   * reported once), and `KiroraError` itself with no token and no `fetchUserToken`, or an
   * `apiUrl` that isn't an address. Other push registration errors are logged.
   */
  identify(userToken?: string): Promise<void> {
    return afterTracking(() => this.signIn(userToken));
  }

  private async signIn(userToken: string | undefined): Promise<void> {
    if (this.destroyed) {
      return;
    }
    if (this.api.urlProblem) {
      throw new KiroraError(this.api.urlProblem);
    }
    this.inApp?.holdVisitor();
    const call = ++this.signInCalls;
    try {
      await this.trackSignIn(
        this.identity.signIn(userTokenOf(userToken), () => this.onSignedIn(call)),
      );
    } catch (error) {
      // Nobody signed in after all: they may still be a visitor.
      this.startVisitorIfAllowed();
      throw asKiroraError(error);
    }
  }

  /** `call`, which showMessage() waits for, with every identify() and logout() before it. */
  private trackSignIn<T>(call: Promise<T>): Promise<T> {
    const quietly = () => undefined;
    this.signingIn++;
    const settled = call.then(quietly, quietly).then(() => {
      this.signingIn--;
    });
    this.signIns = Promise.all([this.signIns, settled]).then(quietly);
    return call;
  }

  /** Once the identify() and logout() calls before now have settled. */
  private async signedInAsCalled(): Promise<void> {
    await this.signIns;
    await this.identity.settled();
  }

  /** Once no identify() or logout() is under way, however many follow. */
  private async signInsSettled(): Promise<void> {
    while (this.signingIn > 0) {
      await this.signIns;
    }
  }

  /**
   * Runs `act` as whoever the calls before it leave signed in: at once, unless a sign-in
   * or sign-out called before is still under way.
   */
  private async asSignedIn<T>(act: () => T): Promise<Awaited<T>> {
    if (this.signingIn > 0) {
      await this.signedInAsCalled();
    }
    return await act();
  }

  /**
   * Call before your own sign-out. Tries to send the user's queued events and to detach
   * this browser from their pushes, within 5 seconds, then forgets the user and anything
   * of theirs still unsent. Never rejects. If Kirora can't be told, the browser's push
   * subscription is cancelled, and the detachment is retried in the background while the
   * page stays open.
   */
  logout(): Promise<void> {
    return afterTracking(() => {
      if (this.destroyed) {
        return Promise.resolve();
      }
      const call = ++this.signInCalls;
      const logout = {
        id: uuid(),
        subject: this.identity.user?.subject,
        at: eventTime().getTime(),
      };
      // Saved first: the page may close during the waits.
      this.unfinishedLogouts.save(logout);
      this.push.detachIfPageCloses();
      // The events waiting from before sign-in, noted now: events tracked during this
      // logout aren't among them, and wait for the next user.
      const waitingBefore = this.queue.unboundKeys().catch(() => NONE_WAITING);
      this.logoutsUnderWay.set(call, { logout, waitingBefore });
      return this.trackLogout(
        logout,
        this.signOut(call, waitingBefore).finally(() =>
          this.logoutsUnderWay.delete(call),
        ),
      );
    });
  }

  /** Forgets logout `id` once `done`; not if destroy() cut it short, for the next client. */
  private trackLogout({ id }: UnfinishedLogout, done: Promise<void>): Promise<void> {
    this.logoutsHandledHere.add(id);
    return this.trackSignIn(
      done.finally(() => {
        if (!this.destroyed) {
          this.unfinishedLogouts.remove(id);
        }
      }),
    );
  }

  /**
   * Finishes the logouts a closed page left, before `signingIn` adopts any event or this
   * browser is registered for them. One still under way in another tab is finished too, as
   * nothing tells them apart.
   */
  private finishLogouts(signingIn?: SignedInUser): void {
    for (const logout of this.unfinishedLogouts.list()) {
      if (!this.logoutsHandledHere.has(logout.id)) {
        void this.trackLogout(logout, this.finishLogout(logout, signingIn?.subject));
      }
    }
  }

  /**
   * Everything is asked for at once, ahead of what the sign-in asks for next. Only the
   * outgoing user's goes, as someone else may be signed in in another tab; or, if that page
   * didn't know who was signing out, what a logout() with nobody signed in clears. If it's
   * they who sign in again (`signingIn`), only their events from before go. Never rejects.
   */
  private async finishLogout(
    { subject, at }: UnfinishedLogout,
    signingIn: string | undefined,
  ): Promise<void> {
    const cleared = this.queue
      .clearSignedOut(subject, at)
      .catch((error: unknown) => this.log('error', "Couldn't clear events", error));
    if (subject === undefined || subject !== signingIn) {
      if (subject === undefined) {
        this.tracker.stopBorrowingSessions();
      } else {
        this.tracker.signedOut(subject);
      }
      this.cleanInApp({ signingOut: subject, stays: signingIn });
      await this.push.detachBySecret(Date.now() + LOGOUT_DEADLINE_MS, subject);
    }
    await cleared;
  }

  private async signOut(
    call: number,
    waitingBefore: Promise<WaitingKeys>,
  ): Promise<void> {
    // Every step stops being waited for at the deadline, and carries on in the background
    // if need be, in order: Kirora may not answer, and another tab, suspended, may hold
    // the queue's lock.
    const deadline = Date.now() + LOGOUT_DEADLINE_MS;

    // Who this logout is for is decided by what came before it, never by an identify()
    // called after it.
    const generationBefore = this.identity.generation;
    const userBefore = this.identity.user;

    // Otherwise its push registration could land after the detachment. A sign-in still
    // waiting for its token at the deadline is abandoned, as this logout came after it,
    // unless a newer sign-in has started since.
    const settled = await settledBy(this.identity.settled(), deadline);
    const newerSignIn = this.identity.generation !== generationBefore;
    if (!settled && !newerSignIn) {
      this.identity.abandonSignIn();
    }
    this.makeInboxChanges(call - 1);

    // The user a sign-in under way when logout() was called set, or failing that whoever
    // was signed in then. A sign-in started since is newer, so it stays.
    const user = newerSignIn ? userBefore : this.identity.user;
    if (user) {
      await this.signOutUser(user, waitingBefore, deadline);
    } else {
      await this.signOutNobody(waitingBefore, deadline);
    }
  }

  /**
   * logout() for `user`: their events are sent and this browser detached from their
   * pushes, side by side; then they're signed out, and anything of theirs still unsent is
   * dropped, with the events waiting from before sign-in.
   */
  private async signOutUser(
    user: SignedInUser,
    waitingBefore: Promise<WaitingKeys>,
    deadline: number,
  ): Promise<void> {
    this.identity.signingOut(user);
    // The outgoing user's messages go at once, from the screen and the device; unless
    // they've signed in again since, when all of it is theirs still.
    const { user: now } = this.identity;
    let inboxSent: Promise<void> | undefined;
    if (now === user || now?.subject !== user.subject) {
      inboxSent = this.inApp?.signOut(user.subject, deadline);
      this.cleanInApp({
        signingOut: user.subject,
        stays: now === user ? undefined : now?.subject,
      });
    }
    try {
      // Together, so a send that hangs can't leave the detachment no time.
      const [sent] = await Promise.all([
        settledBy(this.delivery.flush(), deadline),
        settledBy(this.push.detach(user, deadline), deadline),
        inboxSent,
      ]);
      if (!sent) {
        this.log(
          'error',
          "Gave up waiting for Kirora; the user's unsent events are dropped",
        );
      }

      await settledBy(this.dropEventsFromBeforeSignIn(waitingBefore, 'all'), deadline);
      const signedOut = this.identity.signOut(user);

      // Anything left is this user's, so it never goes as the next one; but if they
      // signed in again meanwhile, it's theirs to send.
      if (this.identity.user?.subject !== user.subject) {
        const cleared = this.queue.clearOwnedBy((owner) => owner === user.subject);
        await settledBy(cleared, deadline);
      }
      if (signedOut) {
        this.tracker.signedOut(user.subject);
      }
      // Kept past a consent withdrawal only so this browser could be detached.
      if (this.consent.refused) {
        this.forgetDeviceIdIfUnused();
      }
    } catch (error) {
      this.log('error', 'Logout failed to clean up', error);
    } finally {
      // If cleanup failed before signing them out, they're still here: news again.
      this.identity.signedOut(user);
      // Whoever uses the browser next is a new visitor, if they've consented.
      this.startVisitorIfAllowed();
    }
  }

  /**
   * logout() with nobody signed in, as after a reload where the app restored its own
   * session: the browser's last registration is still detached, by its device secret,
   * and the waiting events that went on a signed-in user's visit are dropped. A plain
   * visitor's events stay, for when they sign up.
   */
  private async signOutNobody(
    waitingBefore: Promise<WaitingKeys>,
    deadline: number,
  ): Promise<void> {
    // Whoever it was, such as the user of a page before a reload: their in-app data goes.
    // First, before a newer sign-in has any of its own; and never that user's.
    this.cleanInApp({ signingOut: undefined, stays: this.identity.user?.subject });
    await Promise.all([
      settledBy(this.push.detachBySecret(deadline), deadline),
      settledBy(this.dropEventsFromBeforeSignIn(waitingBefore, 'borrowed'), deadline),
    ]);
    // Whoever it was, activity here no longer continues their session.
    this.tracker.stopBorrowingSessions();
  }

  /**
   * Tracks an event, with a copy of `properties` as they are now. Events Kirora rejects
   * are logged; the rest still go through.
   */
  track(name: string, properties: EventProperties = {}): void {
    if (this.destroyed) {
      return;
    }
    whileTracking(() => {
      this.tracker.track(name, properties);
      // Whatever the page passed, a message's trigger can't make track() throw.
      try {
        this.inApp?.eventTracked(name, properties);
      } catch {
        // Not an event a message can wait for.
      }
    });
  }

  /** Tracks `Page Viewed`, for calling from your router instead of `trackPageViews`. */
  trackPageView(): void {
    if (this.destroyed) {
      return;
    }
    whileTracking(() => {
      this.tracker.trackPageView();
      // A message can wait for a page view, as for any event (format 10).
      try {
        this.inApp?.eventTracked(PAGE_VIEWED_EVENT, { ...pageContext().page });
      } catch {
        // Not an event a message can wait for.
      }
    });
  }

  /**
   * For `requireTrackingConsent`. Withdrawing consent also clears queued events, the
   * session, and the device id unless a push registration still needs it to detach.
   */
  setTrackingConsent(granted: boolean): void {
    if (granted !== true) {
      this.tracker.refuseBeingFiltered();
    }
    void afterTracking(() => Promise.resolve(this.answerTrackingConsent(granted)));
  }

  private answerTrackingConsent(granted: boolean): void {
    const newlyAllowed = this.consent.answer(granted === true);
    if (granted !== true) {
      this.delivery.cancel();
      this.forgetTracking();
    }
    // A visitor's own yes, whether or not tracking was already allowed.
    if (granted === true) {
      this.startVisitorIfAllowed();
    }
    if (!newlyAllowed || this.destroyed) {
      return;
    }
    // Tracking starts from now: this is activity, but nothing skipped before is made up.
    this.tracker.noteActivity();
    void this.delivery.flush();
  }

  /**
   * Hears taps on Kirora pushes and their buttons, with the push's `data`, after each tap
   * was reported. A tap reaches the page its link opened, or the tab it brought forward;
   * one that arrived before any listener is held (the latest ten) and given to the first.
   * Only pages on your own site hear taps.
   */
  addNotificationClickListener(listener: NotificationClickListener): void {
    if (typeof listener === 'function') {
      this.taps.add(listener);
    }
  }

  removeNotificationClickListener(listener: NotificationClickListener): void {
    this.taps.remove(listener);
  }

  /**
   * Hears what happens to in-app messages: `shown`, `clicked`, `dismissed` and `failed`,
   * each with the message's ids, never what it says. It can't change what the SDK does,
   * and an error it throws doesn't affect the message.
   */
  addInAppListener(listener: InAppListener): void {
    if (typeof listener === 'function') {
      this.inAppListeners.add(listener);
    }
  }

  removeInAppListener(listener: InAppListener): void {
    this.inAppListeners.delete(listener);
  }

  /**
   * Pauses in-app messages, for a page where nothing should interrupt, such as checkout.
   * Nothing new is shown until `resumeInApp()`; a message already on screen stays.
   */
  pauseInApp(): void {
    this.inApp?.setPaused(true);
  }

  /**
   * Shows a live in-app campaign's message now, to the user signed in or the visitor, for
   * a help link or a support agent: only a campaign set to show on demand. Its audience,
   * page rules and how often it shows are skipped. Nothing happens while in-app messages
   * are off or paused. It waits for any `identify()` or `logout()` called before it, and
   * shows only to the user they leave signed in. Then it waits up to 10 seconds for the
   * in-app connection; if none is ready by then, or another user signs in meanwhile, it
   * resolves without showing anything. Rejects with Kirora's error, such as for a
   * campaign that isn't live, isn't in-app or isn't set to show on demand.
   */
  async showMessage(campaignId: string): Promise<void> {
    // As whoever the calls before it leave signed in.
    await this.signedInAsCalled();
    if (!this.destroyed) {
      await this.inApp?.showMessage(String(campaignId), this.identity.user?.subject);
    }
  }

  /** Resumes in-app messages, showing any that are ready. */
  resumeInApp(): void {
    this.inApp?.setPaused(false);
  }

  /**
   * Opens Kirora's inbox panel, for a site with its own inbox button. Called while a user
   * is signing in, it opens once they are, or not at all if that takes more than 10
   * seconds. Nothing happens while nobody is signed in or in-app messages are off.
   */
  openInbox(): void {
    const until = Date.now() + STREAM_WAIT_MS;
    const call = ++this.inboxPanelCalls;
    void this.asSignedIn(() => {
      // Closed since: this one came too late.
      if (call === this.inboxPanelCalls) {
        this.inApp?.showInbox(true, until);
      }
    });
  }

  closeInbox(): void {
    this.inboxPanelCalls++;
    this.inApp?.showInbox(false);
  }

  /**
   * Replaces the `inboxTheme` option. An open inbox is drawn again at once. Pass nothing
   * to go back to the workspace's theme. For light and dark mode, see `setColorScheme()`.
   */
  setInboxTheme(theme?: KiroraInboxTheme): void {
    this.inApp?.setInboxTheme(theme);
  }

  /**
   * Replaces the `colorScheme` option, such as when your site's own dark mode switch is
   * used. A message on screen and an open inbox change at once, keeping what the customer
   * entered.
   */
  setColorScheme(scheme: ColorScheme): void {
    this.colorMode.set(scheme);
  }

  /**
   * Hears the inbox: called at once, then on every change, with the unread count and the
   * messages, newest first. For your own button's count, or your own list. An error it
   * throws doesn't affect the inbox.
   */
  addInboxListener(listener: InboxListener): void {
    if (typeof listener === 'function' && !this.inboxListeners.has(listener)) {
      this.inboxListeners.add(listener);
      this.notifyInboxListener(listener);
    }
  }

  removeInboxListener(listener: InboxListener): void {
    this.inboxListeners.delete(listener);
  }

  /**
   * The inbox, newest first, for your own list. Show every title and body whole. Empty
   * while nobody is signed in.
   */
  getInboxMessages(): InboxMessage[] {
    return this.inApp?.inbox?.messages() ?? [];
  }

  /**
   * Marks a message read or unread, on every device of the user. The first read counts as
   * the message's open. Rejects when Kirora can't be reached, before the inbox has
   * loaded, or for an unknown message.
   */
  async markInboxMessageRead(messageId: string, read: boolean): Promise<void> {
    await this.changeInbox(() => {
      const inbox = this.loadedInbox();
      if (!inbox.has(String(messageId))) {
        throw new KiroraError(`no inbox message ${messageId}`);
      }
      return inbox.markRead(String(messageId), read === true);
    });
  }

  /**
   * Loads the next older messages, for your own list reaching its end; the inbox
   * listener then hears them. Kirora's panel does this itself when scrolled to the
   * bottom. Does nothing when `hasMore` is false. Rejects when Kirora can't be reached.
   */
  async fetchNextInboxPage(): Promise<void> {
    await this.asSignedIn(() => {
      const inbox = this.inApp?.inbox;
      return inbox?.loaded ? inbox.fetchNextPage() : undefined;
    });
  }

  /** Marks every message read. Rejects when Kirora can't be reached. */
  async markAllInboxMessagesRead(): Promise<void> {
    await this.changeInbox(() => this.loadedInbox().markAllRead());
  }

  /**
   * Deletes a message on every device of the user. Rejects with Kirora's error when the
   * workspace doesn't allow deleting, or the message is transactional.
   */
  async deleteInboxMessage(messageId: string): Promise<void> {
    await this.changeInbox(() => this.loadedInbox().remove(String(messageId)));
  }

  /**
   * Makes a change to the inbox of whoever is signed in, or of whoever the identify()
   * under way signs in: at once, or once the calls before it settle, and always before a
   * later identify() or logout() changes the user. Changes keep the order they were made.
   */
  private changeInbox<T>(change: () => T | Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const call = this.signInCalls;
      const make = () => {
        (async () => change())().then(resolve, (error: unknown) =>
          // The script tag's in-app file has its own copy of the error classes.
          reject(asKiroraError(error)),
        );
      };
      if (!this.signingIn && !this.inboxChanges.length) {
        make();
        return;
      }
      this.inboxChanges.push({ call, make });
      void this.signIns.then(() => this.makeInboxChanges(call));
    });
  }

  /** Makes the inbox changes still waiting from up to the sign-in or sign-out `call`. */
  private makeInboxChanges(call: number): void {
    while (this.inboxChanges[0] && this.inboxChanges[0].call <= call) {
      this.inboxChanges.shift()!.make();
    }
  }

  /** The signed-in user's inbox, once it has loaded; a change asked for before fails. */
  private loadedInbox(): NonNullable<LazyInApp['inbox']> {
    const inbox = this.inApp?.inbox;
    // Until its list arrives, a change could touch messages nobody has seen.
    if (!inbox?.loaded) {
      throw new KiroraError('the inbox is not loaded: no user is signed in, or not yet');
    }
    return inbox;
  }

  /**
   * Opens a message's link, or its `primary` or `secondary` button's, as the SDK's panel
   * does: `handleDeepLink` and `linkSchemes` apply. It marks the message read and records
   * the click.
   */
  openInboxMessage(messageId: string, button?: 'primary' | 'secondary'): void {
    this.changeInbox(() =>
      this.inApp?.inbox?.open(
        String(messageId),
        button === 'primary' || button === 'secondary' ? button : undefined,
      ),
    ).catch((error: unknown) =>
      this.log('error', 'Could not open the inbox message', error),
    );
  }

  private notifyInboxListener(listener: InboxListener): void {
    const inbox = this.inApp?.inbox;
    try {
      listener({
        unreadCount: inbox?.unreadCount ?? 0,
        messages: inbox?.messages() ?? [],
        hasMore: inbox?.loaded === true && inbox.hasMore,
      });
    } catch (error) {
      this.log('error', 'An inbox listener threw', error);
    }
  }

  /**
   * Shows the notification prompt, then registers this browser if granted. Call it from a
   * click; browsers block it otherwise. A failed registration is logged, and
   * `getPushStatus()` says `disabled`.
   */
  requestPushPermission(): Promise<PushPermission> {
    return this.push.requestPermission();
  }

  /**
   * This browser's push, for a "notifications on/off" setting: `enabled`, `disabled`, or
   * the permission (`denied`, `unanswered`, `unsupported`). Never prompts; waits for a
   * sign-in under way.
   */
  async getPushStatus(): Promise<PushStatus> {
    await this.identity.settled();
    return this.push.status();
  }

  /**
   * This browser's own push on/off, kept on the device for whoever signs in, as opposed
   * to marketing consent. Off detaches the browser and cancels its subscription; on
   * registers it again if permission is already granted, never prompting. Never rejects.
   */
  async setPushEnabled(enabled: boolean): Promise<void> {
    if (this.destroyed) {
      return;
    }
    // Saved first: the page may close before a sign-in under way ends.
    this.push.saveChoice(enabled === true);
    await this.identity.settled();
    try {
      await this.push.applyChoice();
    } catch (error) {
      this.log('error', `Couldn't turn push ${enabled === true ? 'on' : 'off'}`, error);
    }
  }

  /**
   * Records consent to marketing pushes. Browser permission alone doesn't count. Rejects
   * with a `KiroraError` when Kirora hasn't recorded the choice: `KiroraApiError` for its
   * refusal, `UserTokenError`, or `KiroraError` itself when nobody is signed in or Kirora
   * couldn't be reached. Ask again later. After `destroy()` it does nothing.
   */
  async setPushConsent(granted: boolean): Promise<void> {
    await this.identity.settled();
    if (this.destroyed) {
      return;
    }
    // Rejects only with the SDK's own errors.
    await this.api.request('PUT', '/push-consent', { body: { granted } });
  }

  /**
   * Sends queued events now. Resolving doesn't mean all were accepted: after a network
   * or server failure they wait for a retry.
   */
  flush(): Promise<void> {
    return this.delivery.flush();
  }

  /**
   * Stops this client's timers and listeners at once, without sending or deleting
   * anything: for hot reload, tests, or replacing the client. A destroyed client tracks
   * and sends nothing; events still waiting stay on the device for the next client.
   */
  destroy(): void {
    void afterTracking(() => Promise.resolve(this.stop()));
  }

  private stop(): void {
    this.destroyed = true;
    // Forgetting the user stops work already under way for them, such as a sign-in
    // waiting for its token or a push registration, at its next step.
    this.identity.end();
    this.delivery.destroy();
    this.push.destroy();
    this.inApp?.destroy();
    for (const stop of this.stopWatching.splice(0)) {
      stop();
    }
  }

  /** Forgets what tracking stored, as when the visitor refuses it. */
  private forgetTracking(): void {
    this.tracker.forget();
    this.forgetDeviceIdIfUnused();
    // In-app displays and clicks waiting from before, e.g. from another tab.
    this.inApp?.trackingWithdrawn();
    this.cleanInApp({ tracking: false });
  }

  /** The device id is also the installation id, so a push registration still needs it. */
  private forgetDeviceIdIfUnused(): void {
    if (!this.push.registered) {
      this.siteStorage.removeItem(this.installationIdKey);
      // The secret goes with the device id: a new id gets a new one.
      this.deviceSecret.forget();
    }
  }

  /**
   * Drops those of `waiting` (`all`, or those `borrowed` from a signed-in user's visit)
   * still waiting from before sign-in, as a user signs out:
   * whoever signed out tracked them, so the next user to sign in must not adopt them. Run
   * once a sign-in under way has settled, as it adopts those it can, for the user signing
   * out. Never rejects.
   */
  private async dropEventsFromBeforeSignIn(
    waiting: Promise<WaitingKeys>,
    which: keyof WaitingKeys,
  ): Promise<void> {
    try {
      const keys = (await waiting)[which];
      await this.queue.removeUnbound(keys);
    } catch (error) {
      this.log('error', "Couldn't clear events", error);
    }
  }

  /**
   * Forgets events left by earlier sign-ins with tokens naming no one: they'd otherwise
   * wait for good, crowding out the events that can go. Only once they're old, as another
   * tab may still be signed in to send them. Never `subject`'s, who signed in now.
   */
  private clearOrphanedEvents(subject: string | undefined): void {
    const staleBefore = Date.now() - ORPHAN_EVENT_AGE_MS;
    const orphaned = (owner: string, event: QueuedEvent) =>
      owner !== subject &&
      isUnnamedSubject(owner) &&
      Date.parse(event.occurredAt) < staleBefore;

    this.queue
      .clearOwnedBy(orphaned)
      .catch((error: unknown) => this.log('error', "Couldn't clear old events", error));
  }

  /** In-app messages, loaded once a user signs in, with the site's options. */
  private createInApp(options: KiroraOptions, storage: KeyValueStorage): LazyInApp {
    const { handleDeepLink, handleInAppAction, linkSchemes } = options;
    return new LazyInApp(
      {
        api: this.api,
        identity: this.identity,
        storage,
        siteStorage: this.siteStorage,
        log: this.log,
        colorMode: this.colorMode,
        // Straight to the tracker: an event from a message's own action never starts
        // another message (clause 4.5).
        track: (name, properties) => {
          if (!this.destroyed) {
            this.tracker.track(name, properties ?? {});
          }
        },
        trackingAllowed: () => this.consent.allowed,
        allowed: {
          // Only where the browser can tell a tap inside the frame from a script: without
          // that, its links couldn't open (Safari before 16.4, Firefox before 120).
          html: options.allowCustomHtml === true && 'userActivation' in navigator,
          push: options.push !== undefined,
        },
        requestPush: async (marketingConsent) => {
          // The consent is the user's who saw the message, never one who signs in while
          // the browser's prompt is open.
          const user = this.identity.user;
          try {
            const permission = await this.push.requestPermission();
            if (
              marketingConsent &&
              permission === 'granted' &&
              user &&
              !this.destroyed &&
              this.identity.user?.subject === user.subject
            ) {
              await this.api.request('PUT', '/push-consent', {
                body: { granted: true },
                as: user,
              });
            }
          } catch (error) {
            this.log(
              'error',
              'Push permission or consent from an in-app message failed',
              error,
            );
          }
        },
        linkSchemes: Array.isArray(linkSchemes) ? linkSchemes.map(String) : [],
        openLink: (url) => {
          try {
            return typeof handleDeepLink === 'function' && handleDeepLink(url) === true;
          } catch (error) {
            this.log('error', 'handleDeepLink threw; opening the link', error);
            return false;
          }
        },
        runAction: (action) => {
          if (typeof handleInAppAction !== 'function') {
            this.log(
              'debug',
              `In-app action ${action.action} not run: no handleInAppAction`,
            );
            return false;
          }
          try {
            handleInAppAction(action);
            return true;
          } catch (error) {
            this.log('error', `handleInAppAction threw for ${action.action}`, error);
            return false;
          }
        },
        inboxButton: options.inboxButton !== false,
        inboxChanged: () => {
          for (const listener of this.inboxListeners) {
            this.notifyInboxListener(listener);
          }
        },
        signal: (signal) => {
          for (const listener of this.inAppListeners) {
            try {
              listener({ ...signal });
            } catch (error) {
              this.log('error', 'An in-app listener threw', error);
            }
          }
        },
      },
      typeof options.inApp === 'object' && options.inApp?.startPaused === true,
      options.inboxTheme,
    );
  }

  /** Once signed in: adopt and send what waits, and register this browser for push. */
  private async onSignedIn(call: number): Promise<void> {
    const { user } = this.identity;
    // The first logout() called since, which this sign-in was still under way for.
    const [endedBy] = [...this.logoutsUnderWay]
      .filter(([logoutCall]) => logoutCall > call)
      .map(([, underWay]) => underWay);
    if (user && !this.destroyed) {
      if (endedBy) {
        // It signs out this user, not the one signed in when it was called.
        endedBy.logout.subject = user.subject;
        this.unfinishedLogouts.save(endedBy.logout);
      }
      this.finishLogouts(user);
    }
    this.makeInboxChanges(call - 1);
    // The new user's messages at once, and the previous user's gone: not after the events
    // below, which may wait on another tab.
    if (user && !this.destroyed) {
      this.inApp?.start(user);
    }

    // What was tracked before sign-in is this user's from now on, whoever signs in next,
    // unless Kirora refuses their token before accepting any request.
    if (user) {
      try {
        // Never what was tracked after a logout(): that's the next user's.
        await this.delivery.adopt(user, endedBy && (await endedBy.waitingBefore).all);
      } catch (error) {
        this.log('error', "Couldn't adopt events", error);
      }
    }

    this.clearOrphanedEvents(user?.subject);
    void this.delivery.flush();
    try {
      await this.push.register();
    } catch (error) {
      if (isTokenRefusal(error) || error instanceof UserTokenError) {
        throw error;
      }
      this.log('error', 'Push registration failed', error);
    }
  }
}

/**
 * The token `identify()` was given, or undefined for none. Plain JavaScript can pass
 * anything, e.g. the user instead of their token, which Kirora would refuse without
 * saying why; that's refused here instead.
 */
function userTokenOf(argument: unknown): string | undefined {
  if (argument === undefined || argument === null) {
    return undefined;
  }
  if (typeof argument === 'string' && argument !== '') {
    return argument;
  }
  throw new KiroraError(
    'identify() takes a user token, or nothing to use fetchUserToken',
  );
}
