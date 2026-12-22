import type { SignedInUser } from '../identity/identity.js';
import { STORAGE_KEYS } from '../storage/keys.js';
import { Backoff, MAX_RETRY_MS, RETRY_MS } from '../utils/backoff.js';
import { sessionStore } from './cleanup.js';
import type * as InAppModule from './in-app.js';
import type { InAppDependencies } from './dependencies.js';
import type { InApp } from './in-app.js';
import { dropWanted, settleWanted, wanted, type Wanted } from './wanted.js';

/** The page address parameter naming a campaign to show on demand (correction 16). */
const LINK_PARAMETER = 'kirora_message';

/** True in the script-tag build (build.mjs), which can't split a file of its own. */
declare const __SCRIPT_TAG__: boolean;

/**
 * Where the script-tag build finds the in-app code: `kirora-in-app.min.js`, next to
 * `kirora.min.js` on the CDN or the site. Read while the script runs: `currentScript`
 * is empty later.
 */
const scriptTagSrc =
  __SCRIPT_TAG__ && document.currentScript instanceof HTMLScriptElement
    ? document.currentScript.src
    : '';

/** Loads the in-app code. `failures`: how many tries failed before this one. */
function loadInApp(failures: number): Promise<typeof InAppModule> {
  if (!__SCRIPT_TAG__) {
    // The npm build splits this into a chunk of its own.
    return import('./in-app.js');
  }
  // Some browsers remember a failed import by its address, so each retry has its own.
  const retry = failures ? `?retry=${failures}` : '';
  return scriptTagSrc
    ? import(new URL(`kirora-in-app.min.js${retry}`, scriptTagSrc).href)
    : Promise.reject(new Error('kirora.min.js was not loaded from a <script> element'));
}

/**
 * The `inApp` option's code, loaded once a user signs in, so other visitors and sites
 * don't download it. Until it arrives this keeps who is signed in and who signed out, and
 * hands both over; it never replays calls, which could open a stream for a user gone.
 */
export class LazyInApp {
  private inApp: InApp | undefined;
  private user: SignedInUser | undefined;
  private loading = false;
  /** A visitor's stream asked for before the code arrived. */
  private visitorWanted = false;
  /** `pauseInApp()`, kept until the code arrives. */
  private paused: boolean;
  /** `inboxTheme` or the latest `setInboxTheme()`, kept until the code arrives. */
  private inboxTheme: unknown;
  private destroyed = false;
  /** `openInbox()` called for the user signing in, kept until the code arrives. */
  private inboxOpen = false;
  private failures = 0;
  private readonly backoff = new Backoff(RETRY_MS, MAX_RETRY_MS);
  private retry: ReturnType<typeof setTimeout> | undefined;
  /** Campaigns to show on demand, asked for before the code arrived. */
  private wanted: Wanted[] = [];

  constructor(
    private readonly deps: InAppDependencies,
    startPaused: boolean,
    inboxTheme?: unknown,
  ) {
    this.paused = startPaused;
    this.inboxTheme = inboxTheme;
    // A link to a campaign shown on demand (correction 16): read once, and taken out of
    // the address so a reload or a shared link doesn't show it again.
    try {
      const url = new URL(location.href);
      const campaignId = url.searchParams.get(LINK_PARAMETER);
      if (campaignId !== null) {
        // Cut out as text: writing `searchParams` back would rewrite the site's own
        // parameters, `%20` as `+` for example.
        url.search = url.search
          .slice(1)
          .split('&')
          .filter((part) => part.split('=')[0] !== LINK_PARAMETER)
          .join('&');
        history.replaceState(history.state, '', url.href);
        if (campaignId) {
          wanted(this.wanted, campaignId).catch((error: unknown) =>
            deps.log('error', 'The linked in-app message could not be shown', error),
          );
        }
      }
    } catch {
      // An address this browser can't change: the link is left as it is.
    }
  }

  /**
   * Shows a campaign's message now, if the business set it to show on demand. Before the
   * code arrives, or anyone is signed in, it shows once they are.
   */
  showMessage(campaignId: string, subject?: string): Promise<void> {
    if (this.inApp) {
      return this.inApp.showMessage(campaignId, subject);
    }
    // Paused: nothing happens, now or once the code arrives.
    if (this.paused) {
      return Promise.resolve();
    }
    return wanted(this.wanted, campaignId, subject);
  }

  /** The signed-in user's inbox, once the code has arrived. */
  get inbox(): InApp['inbox'] {
    return this.inApp?.inbox;
  }

  /** Opens or closes Kirora's inbox panel, once the code arrives if it hasn't. */
  showInbox(open: boolean): void {
    this.inboxOpen = open && !this.inApp && !!this.user;
    this.inApp?.showInbox(open);
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
    this.inApp?.setPaused(paused);
  }

  setInboxTheme(theme: unknown): void {
    this.inboxTheme = theme;
    this.inApp?.setInboxTheme(theme);
  }

  start(user: SignedInUser): void {
    // Turned off for the workspace earlier in this browser session: not even loaded. The
    // previous user's messages still go.
    if (this.disabledThisSession()) {
      if (this.user && this.user.subject !== user.subject) {
        this.signOut(this.user.subject);
      }
      return;
    }
    this.user = user;
    this.visitorWanted = false;
    if (this.inApp) {
      this.guarded((inApp) => inApp.start(user));
    } else {
      this.load();
    }
  }

  /** A website visitor, once consented: started when the code arrives. */
  startVisitor(): void {
    if (
      this.disabledThisSession() ||
      this.user ||
      // Not on the workspace's plan, as an earlier page heard: the code isn't needed.
      sessionStore()?.getItem(STORAGE_KEYS.visitorsUnavailable(this.deps.api.namespace))
    ) {
      return;
    }
    this.visitorWanted = true;
    if (this.inApp) {
      void this.inApp.startVisitor();
    } else {
      this.load();
    }
  }

  /** Someone is signing in: a visitor not started yet waits to see who. */
  holdVisitor(): void {
    this.visitorWanted = false;
  }

  /** `subject` signs out; a newer sign-in by someone else is left alone. */
  signOut(subject: string): void {
    if (this.user?.subject === subject) {
      this.user = undefined;
      this.inboxOpen = false;
      if (!this.inApp) {
        // Who they were before signing in goes with them: the next visitor isn't them.
        this.deps.siteStorage.removeItem(
          STORAGE_KEYS.visitorToken(this.deps.api.namespace),
        );
      }
    }
    this.guarded((inApp) => inApp.signOut(subject));
  }

  /** In-app code that fails is logged: signing in and out go on without it. */
  private guarded(call: (inApp: InApp) => void): void {
    try {
      if (this.inApp) {
        call(this.inApp);
      }
    } catch (error) {
      this.deps.log('error', 'In-app messages failed', error);
    }
  }

  destroy(): void {
    this.destroyed = true;
    dropWanted(this.wanted);
    clearTimeout(this.retry);
    this.inApp?.destroy();
  }

  /** Online again or back on the page: stops waiting out any backoff. */
  retryNow(): void {
    if (this.inApp) {
      this.inApp.retryNow();
    } else if (this.user || this.visitorWanted) {
      this.load();
    }
  }

  /** Tracking consent was withdrawn: unsent displays and clicks are forgotten. */
  trackingWithdrawn(): void {
    this.visitorWanted = false;
    this.inApp?.trackingWithdrawn();
  }

  /** The site recorded an event: it may start a waiting message (clause 4.5). */
  eventTracked(name: string, properties: Record<string, unknown>): void {
    this.inApp?.eventTracked(name, properties);
  }

  /** The page was hidden and may be closing. */
  hidden(): void {
    this.inApp?.hidden();
  }

  evaluate(): void {
    this.inApp?.evaluate();
  }

  private disabledThisSession(): boolean {
    const key = STORAGE_KEYS.inAppDisabled(this.deps.api.namespace);
    return Boolean(sessionStore()?.getItem(key));
  }

  private load(): void {
    if (this.loading || this.inApp || this.destroyed) {
      return;
    }
    this.loading = true;
    clearTimeout(this.retry);
    loadInApp(this.failures)
      .then(({ InApp }) => {
        if (this.destroyed) {
          return;
        }
        const inApp = new InApp(this.deps);
        this.inApp = inApp;
        inApp.setPaused(this.paused);
        inApp.setInboxTheme(this.inboxTheme);
        settleWanted(this.wanted, inApp);
        if (this.user) {
          inApp.start(this.user);
          if (this.inboxOpen) {
            inApp.showInbox(true);
          }
        } else if (this.visitorWanted) {
          void inApp.startVisitor();
        }
      })
      .catch((error: unknown) => {
        this.failures++;
        this.deps.log(
          'error',
          'In-app messages could not be loaded; trying again later',
          error,
        );
        this.retry = setTimeout(() => this.load(), this.backoff.failed());
      })
      .finally(() => {
        this.loading = false;
      });
  }
}
