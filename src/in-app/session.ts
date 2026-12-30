// One user's in-app messages in one tab: the stream and the tabs that share it, which
// message shows when, the Confirm before it, and what this browser remembers.

import { isApiError, isTokenRefusal, isUserTokenError, retryAfterOf } from '../errors.js';
import type { SignedInUser } from '../identity/identity.js';
import { type KeyValueStorage, readJson } from '../storage/device-storage.js';
import { STORAGE_KEYS } from '../storage/keys.js';
import type { InAppSignal } from '../types.js';
import { Backoff, MAX_RETRY_MS, RETRY_MS } from '../utils/backoff.js';
import { isPageHidden } from '../utils/page-hidden.js';
import { withoutFragment } from '../tracking/page-context.js';
import { MAX_TIMER_MS } from '../utils/timeout.js';
import { urlOf } from '../utils/url.js';
import { uuid } from '../utils/uuid.js';
import { webLocks } from '../utils/web-locks.js';
import {
  anchorOf,
  checkDelivery,
  matchesPage,
  type DeliveryCheck,
  type Delivery,
} from './delivery.js';
import { Display, ELEMENT_WAIT_MS } from './display.js';
import { isNarrow } from './dom.js';
import { Inbox, type InboxSnapshot } from './inbox.js';
import { Timing } from './timing.js';
import { cleanInApp, isTracking, tabStorage } from './cleanup.js';
import type { InAppReports, NewReport } from './reports.js';
import { readEvents, type StreamEvent } from './sse.js';
import { STREAM_WAIT_MS } from './wanted.js';
import type { InAppDependencies } from './dependencies.js';
import { Placements } from './placements.js';
import type { Resume } from './display.js';

/** Kirora takes addresses up to this long in a visitor's visit. */
const MAX_VISIT_URL = 2048;

/** A visitor's page changes connect again at most this often. */
const VISITOR_RECONNECT_MS = 2_000;

/** A Confirm still unanswered after this has failed (clause 14.3). */
const CONFIRM_TIMEOUT_MS = 3_000;
/** The first wait before reconnecting, doubling with jitter up to `MAX_RETRY_MS`. */
const RECONNECT_MS = 1_000;
/** Kirora pings every 15 seconds: a stream silent for this long has gone. */
const QUIET_MS = 45_000;

/**
 * Whether `delivery` may show here now: its page rules match the page (clause 4.4), and a
 * push primer only where the browser hasn't asked for push permission yet (clause 4.6).
 */
const mayShowHere = (delivery: Delivery): boolean =>
  matchesThisPage(delivery.pageRules) &&
  (!delivery.pushPrimer ||
    (typeof Notification !== 'undefined' && Notification.permission === 'default'));

/** Whether this page is one `rules` name. */
function matchesThisPage(rules: Delivery['pageRules']): boolean {
  return matchesPage(rules, location.pathname, location.search, location.hostname);
}

/** A message that shares the page with the site, rather than covering it. */
const isBannerOrInline = ({ display }: Delivery): boolean =>
  display.mode === 'banner' || display.mode === 'inline';

/** Kirora says the workspace has in-app messages off. */
const isTurnedOff = (error: unknown): boolean =>
  isApiError(error) && error.code === 'IN_APP_DISABLED';

/** The confirm call for a delivery (Message Format clause 3.2). */
const confirmPath = (messageId: string) =>
  `/in-app/messages/${encodeURIComponent(messageId)}/confirm`;

type ConfirmAnswer = {
  decision: 'show' | 'showRevised' | 'notYet' | 'doNotShow';
  delivery?: unknown;
  retryAt?: string;
  serverTime?: string;
};

/** What the tabs of one user tell each other, with that user's `subject`. */
type TabNews =
  | { type: 'hello' }
  | { type: 'connected'; streamId: string; serverTime: number }
  | { type: 'disconnected' }
  /** Try again was pressed: for the tab whose stream is waiting to reconnect. */
  | { type: 'retry' }
  | { type: 'ready'; stateVersion: number }
  | { type: 'delivery'; delivery: string }
  | { type: 'closed'; messageId: string }
  | { type: 'recall'; dispatchId: string }
  /** The whole inbox, for a tab that has just opened. */
  | { type: 'inbox'; snapshot: InboxSnapshot }
  /** An inbox event from the stream, for the others to apply to the inbox they hold. */
  | { type: 'inboxEvent'; name: InboxEventName; data: Record<string, unknown> };
type InboxEventName = 'connected' | 'inbox' | 'inboxState' | 'ready';
type TabMessage = TabNews & { subject: string };
type Connected = Extract<TabNews, { type: 'connected' }>;

/** A delivery waiting to be shown. */
type HeldDelivery = {
  delivery: Delivery;
  /** As received, to pass on to other tabs. */
  raw: string;
  /** Order received, for deliveries of equal priority (clause 14.3). */
  order: number;
  /** Not confirmed again before this (epoch ms, this device's clock). */
  notBefore: number;
  /** After a failed Confirm or draw, the wait before the next (clause 14.4). */
  backoff: Backoff;
  /** Its placement or element has been on the page (clause 15.3). */
  appeared?: true;
  /** Kirora confirmed it already, shown on demand: it skips Confirm once. */
  confirmed?: true;
  /** Since when a resumed tour step's page has been open without its element (ms). */
  missingSince?: number;
};

/**
 * Where a delivery shows: one modal or fullscreen message at a time, and one banner in
 * each position (clause 5.1). A corner banner is a top or bottom one on a narrow page.
 */
function placeOf({ display }: Delivery): string {
  if (display.placementId ?? display.elementId) {
    return `${display.mode}:${display.placementId ?? display.elementId}`;
  }
  if (display.mode !== 'banner') {
    return 'interrupting';
  }
  const { position } = display;
  return isNarrow() ? position.replace(/(Start|End)$/, '') : position;
}

/** What a session tells the `InApp` that owns it. */
export type SessionHooks = {
  inboxChanged: () => void;
  /** The workspace has in-app messages off: nothing of them stays on screen. */
  turnedOff: () => void;
  /** A visitor's session found consent withdrawn, perhaps in another tab. */
  consentGone: () => void;
};

/** One user's in-app messages in this tab. */
export class Session {
  private readonly ended = new AbortController();
  private readonly held = new Map<string, HeldDelivery>();
  private received = 0;
  private channel: BroadcastChannel | undefined;
  private leader = false;
  private streamId: string | undefined;
  /** Kirora's time has been heard, so `clockOffset` can be trusted. */
  private clockKnown = false;
  /** Kirora's clock less this device's, from its latest answer (clause 3.2). */
  private clockOffset = 0;
  private stateVersion: number | undefined;
  /** A save and evaluate are due (see `updateSoon`). */
  private updateDue = false;
  /** A save is due (see `inboxChanged`). */
  private saveDue = false;
  /** Set by `InApp.setPaused`. */
  paused = false;
  /** The stream stopped for good: a token failed, or Kirora refused this SDK. */
  stopped = false;
  /** Places with a Confirm under way or a message on screen (clause 5.1). */
  private readonly busy = new Set<string>();
  /** The messages on screen in this tab, by id. */
  private readonly shown = new Map<string, Display>();
  /**
   * Messages taken down only because the page swapped their placement or element for a
   * new one, after being reported displayed: drawn again, they continue that display.
   */
  private readonly redrawn = new Set<string>();
  /**
   * Shown on demand (correction 16): from showMessage, a link or another message's button,
   * so wherever the page is, without waiting.
   */
  private readonly onDemand = new Set<string>();
  /**
   * Where a message with steps on their own pages is, for the visit (correction 17): it
   * goes on from there on one of that step's pages. `ended`: a tour whose element never
   * came, back next visit.
   */
  private readonly resumes = new Map<string, Resume>();
  /**
   * Banners and inline messages that left the screen part way through, as on a page their
   * rules leave out: back on screen, each goes on as the same display (correction 22).
   */
  private readonly partWay = new Map<string, Display>();
  /** Calls waiting for the stream, which Kirora needs to hold a message for this tab. */
  private streamWaiters: (() => void)[] = [];
  /** When waiting messages are ready (clause 4.5). */
  readonly timing: Timing;
  /** The customer's inbox (clause 5.6): the stream's tab passes it to the others. */
  readonly inbox: Inbox;
  /** Asked the stream's tab for the whole inbox, as this tab opened, and not had it yet. */
  private inboxAsked = false;
  /** The placements and elements on the page. */
  private readonly placements: Placements;
  /** Sendings Kirora recalled this session: none of their messages shows again. */
  private readonly recalled = new Set<string>();
  private wakeTimer: ReturnType<typeof setTimeout> | undefined;
  /** Ends the wait before reconnecting. */
  private reconnectNow: (() => void) | undefined;
  /** The current wait is one Kirora asked for, which coming back online doesn't cut short. */
  private kiroraWait = false;
  /** The connection being opened or read. */
  private attempt: AbortController | undefined;
  private readonly closedKey: string;
  private readonly snoozedKey: string;
  private readonly stateKey: string;

  /** A visitor with nothing to see on this page: the next page connects again. */
  private reconnectOnPage: (() => void) | undefined;
  private pendingHref: string | undefined;
  /** The page the latest Connect was for, and when it ended. */
  private connectHref = '';
  private lastConnectAt = 0;
  private pageTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    public user: SignedInUser,
    private readonly deps: InAppDependencies,
    private readonly hooks: SessionHooks,
    private readonly reports: InAppReports,
    /**
     * The visitor token this browser held before signing in, sent once (adopted). A tab
     * that never holds the stream leaves it in storage, for one that will.
     */
    private adoptVisitorToken?: string,
  ) {
    const { namespace } = deps.api;
    this.closedKey = STORAGE_KEYS.inAppClosed(namespace);
    this.snoozedKey = STORAGE_KEYS.inAppSnoozed(namespace);
    this.stateKey =
      STORAGE_KEYS[user.visitor ? 'inAppVisitorState' : 'inAppState'](namespace);
    this.timing = new Timing(tabStorage(), STORAGE_KEYS.inAppTiming(namespace), () =>
      this.evaluate(),
    );
    this.inbox = new Inbox({
      api: deps.api,
      user: () => this.user,
      linkSchemes: deps.linkSchemes,
      openLink: deps.openLink,
      leave: (url) => {
        // The page goes: its reports are stored first.
        this.reports.storeNow();
        location.assign(url);
      },
      // Not passed to the site's listener: the inbox has its own (clause 15.6).
      report: (report) => this.report(report, undefined),
      log: deps.log,
      changed: () => this.inboxChanged(),
      now: () => (this.clockKnown ? Date.now() + this.clockOffset : undefined),
      retry: () => {
        // The tab that holds the stream connects for them all.
        this.post({ type: 'retry' });
        return this.retryNow();
      },
    });
    this.placements = new Placements({
      // Once connected: until then they go with the Connect.
      put: (sdk) =>
        this.streamId
          ? deps.api.request('PUT', '/in-app/sdk-details', { body: sdk, as: this.user })
          : undefined,
      changed: () => this.evaluate(),
      log: deps.log,
    });
    this.restore();
    const locks = webLocks();
    // Without Web Locks or BroadcastChannel (before Firefox 96 and Safari 15.4), each tab
    // holds a stream of its own: Kirora holds a shown message for one stream, so two tabs
    // still don't show it at once.
    // They can also be refused, in a sandboxed frame for example.
    const alone = () => {
      this.channel?.close();
      this.channel = undefined;
      this.leader = true;
      void this.runStream();
    };
    if (!locks || typeof BroadcastChannel === 'undefined') {
      alone();
      return;
    }
    try {
      this.channel = new BroadcastChannel(`kirora-in-app:${namespace}`);
    } catch {
      alone();
      return;
    }
    this.channel.onmessage = (event: MessageEvent<TabMessage>) =>
      this.onTabMessage(event.data);
    this.inboxAsked = true;
    this.post({ type: 'hello' });
    this.waitToLead = () => {
      locks
        .request(
          `kirora-in-app:${namespace}:${user.subject}`,
          { signal: this.ended.signal },
          () => {
            this.leader = true;
            return this.runStream();
          },
        )
        .catch(() => {
          if (!this.isEnded && !this.leader) {
            alone();
          }
        });
    };
    this.waitToLead();
  }

  /** Waits to hold the stream for this user, with the other tabs. */
  private waitToLead: (() => void) | undefined;

  /** Stops this session: the stream closes and the message on screen goes. */
  end(): void {
    // The stream closes with this tab's session; another tab may take it up. This tab's
    // inbox goes with it, so only the other tabs are told.
    if (this.leader && this.streamId) {
      this.post({ type: 'disconnected' });
    }
    this.ended.abort();
    this.attempt?.abort();
    this.reconnectNow?.();
    this.reconnectOnPage?.();
    this.channel?.close();
    clearTimeout(this.wakeTimer);
    clearTimeout(this.pageTimer);
    this.timing.stop();
    this.inbox.stop();
    this.placements.watch(false);
    this.shown.forEach((shown) => shown.remove(false));
    // Nothing more is confirmed or described for the user who left.
    this.streamId = undefined;
    this.held.clear();
    this.partWay.clear();
    this.wakeWaiters();
  }

  /**
   * Shows a message Kirora picks now (correction 16): a live campaign set to show on
   * demand, or what another message's button shows. Kirora answers as Confirm does, with
   * the delivery already confirmed. Resolves once it's held, or when nothing shows;
   * rejects with the server's error.
   */
  async showNow(
    path: string,
    body: Record<string, unknown>,
    until = Date.now() + STREAM_WAIT_MS,
  ): Promise<void> {
    // Not connected within the wait: nothing is asked.
    if (!this.streamId && !this.stopped) {
      await new Promise<void>((resume) => {
        this.streamWaiters.push(resume);
        setTimeout(resume, until - Date.now());
      });
    }
    if (this.isEnded || this.paused || !this.streamId) {
      return;
    }
    const answer = await this.deps.api.request<ConfirmAnswer>('POST', path, {
      body: { ...body, streamId: this.streamId },
      as: this.user,
      timeoutMs: CONFIRM_TIMEOUT_MS,
    });
    if (this.isEnded || answer?.decision !== 'show') {
      return;
    }
    this.syncClock(Date.parse(answer.serverTime ?? ''));
    const checked = checkDelivery(answer.delivery, this.deps.allowed);
    if (checked.kind !== 'ok') {
      this.reportRejected(answer.delivery, checked);
      return;
    }
    const { delivery } = checked;
    if (
      this.hold(delivery, JSON.stringify(answer.delivery), this.readClosed(), true) ||
      // Already waiting here (its placement gone, say): asked for again, it goes ahead of its
      // usual rules. Only one on screen now is left as it is.
      (this.held.has(delivery.messageId) && !this.shown.has(delivery.messageId))
    ) {
      const held = this.held.get(delivery.messageId)!;
      held.notBefore = 0;
      this.snooze(delivery.messageId, 0);
      // A tour that ended for the visit starts again: the customer asked for it.
      if (this.resumes.get(delivery.messageId)?.ended) {
        this.resumes.delete(delivery.messageId);
      }
      held.confirmed = true;
      // The latest asked for goes first (`evaluate` puts these before the rest).
      held.order = -this.received++;
      this.onDemand.add(delivery.messageId);
      this.save();
      this.evaluate();
    }
  }

  /** Lets every showMessage() waiting for the stream go on. */
  private wakeWaiters(): void {
    this.streamWaiters.splice(0).forEach((resume) => resume());
  }

  /**
   * Where `delivery` was left. Forgotten if this revision no longer has every step they
   * went through: it starts again at its first (correction 17).
   */
  private resumeOf({ messageId, steps }: Delivery): Resume | undefined {
    const resume = this.resumes.get(messageId);
    if (resume?.path?.some((stepId) => !steps.some(({ id }) => id === stepId))) {
      this.resumes.delete(messageId);
      return undefined;
    }
    return resume;
  }

  /** The step `delivery` shows next: where it was left, or its first. */
  private nextStepId(delivery: Delivery): string {
    const partWay = this.partWay.get(delivery.messageId);
    if (partWay) {
      return partWay.stepId;
    }
    const path = this.resumeOf(delivery)?.path;
    return path?.[path.length - 1] ?? delivery.steps[0]!.id;
  }

  /**
   * Whether `delivery` may show here now, on step `stepId`: on one of the step's own
   * pages if it has them, otherwise the message's; on demand, wherever the page is.
   */
  private fitsPage(delivery: Delivery, stepId = this.nextStepId(delivery)): boolean {
    if (this.resumes.get(delivery.messageId)?.ended) {
      return false;
    }
    const pages = delivery.steps.find(({ id }) => id === stepId)?.pageRules;
    return pages
      ? matchesThisPage({ ...pages, domains: delivery.pageRules?.domains })
      : this.onDemand.has(delivery.messageId) || mayShowHere(delivery);
  }

  eventTracked(name: string, properties: Record<string, unknown>): void {
    this.timing.eventTracked(
      name,
      properties,
      Array.from(this.held.values(), ({ delivery }) => delivery),
    );
  }

  /**
   * The messages this tab held for the user before a reload, with their `stateVersion`,
   * so an unchanged reconnect needs nothing sent again. Closed and expired ones are left.
   */
  private restore(): void {
    const store = tabStorage();
    const saved = (store && readJson(store, this.stateKey)) as {
      subject?: string;
      stateVersion?: number;
      deliveries?: string[];
      onDemand?: string[];
      resumes?: Record<string, Resume>;
      inbox?: InboxSnapshot;
    } | null;
    if (saved?.subject !== this.user.subject || !Array.isArray(saved.deliveries)) {
      return;
    }
    // Entries are part of what the version describes: without them, it isn't kept.
    let all = Array.isArray(saved.inbox?.entries);
    const closed = this.readClosed();
    // Expiry waits for Kirora's clock (see `evaluate`). The version is kept only with every
    // message, or an unchanged reconnect would never send back one left out.
    for (const raw of saved.deliveries) {
      const checked = checkDelivery(raw, this.deps.allowed);
      if (checked.kind === 'ok') {
        this.hold(checked.delivery, raw, closed);
        // Shown on demand before the reload: still wherever the page is.
        const { messageId } = checked.delivery;
        if (saved.onDemand?.includes(messageId)) {
          this.onDemand.add(messageId);
        }
        const resume = saved.resumes?.[messageId];
        if (resume) {
          this.resumes.set(messageId, resume);
        }
      } else {
        all = false;
      }
    }
    this.stateVersion = all ? saved.stateVersion : undefined;
    // Last: it saves, and everything else is back by now.
    if (saved.inbox && Array.isArray(saved.inbox.entries)) {
      this.inbox.restore(saved.inbox);
    }
  }

  /** Saves the held messages and their `stateVersion`, together (see `restore`). */
  private save(): void {
    // Once ended, a late Confirm's answer mustn't save a signed-out user's messages again.
    if (this.isEnded) {
      return;
    }
    try {
      tabStorage()?.setItem(
        this.stateKey,
        JSON.stringify({
          subject: this.user.subject,
          stateVersion: this.stateVersion,
          deliveries: [...this.held.values()].map(({ raw }) => raw),
          onDemand: [...this.onDemand],
          resumes: Object.fromEntries(this.resumes),
          inbox: this.inbox.snapshot(),
        }),
      );
    } catch {
      // Full or unavailable: a reload then connects without a version.
    }
  }

  /** The inbox changed: saved, once for changes that come together, and told to the site. */
  private inboxChanged(): void {
    if (this.isEnded) {
      return;
    }
    if (!this.saveDue) {
      this.saveDue = true;
      queueMicrotask(() => {
        this.saveDue = false;
        this.save();
      });
    }
    this.hooks.inboxChanged();
  }

  /**
   * Holds `delivery` as the latest of its message. Answers whether it's held now. `asked`: the
   * customer asked for it (on demand, or a follow-on), so a close Kirora hasn't heard of yet (still
   * batched, or never sent without tracking consent) doesn't hide it. A close holds for the rest.
   */
  private hold(
    delivery: Delivery,
    raw: string,
    closed = this.readClosed(),
    asked = false,
  ): boolean {
    const held = this.held.get(delivery.messageId);
    if (
      (held && held.delivery.revision >= delivery.revision) ||
      // Recalled, even while Kirora was answering for it.
      this.recalled.has(delivery.dispatchId)
    ) {
      return false;
    }
    if (delivery.messageId in closed) {
      if (!asked) {
        return false;
      }
      delete closed[delivery.messageId];
      this.deps.storage.setItem(this.closedKey, JSON.stringify(closed));
    }
    // A new revision starts from its first step.
    this.partWay.delete(delivery.messageId);
    this.held.set(delivery.messageId, {
      delivery,
      raw,
      order: held?.order ?? this.received++,
      notBefore: 0,
      backoff: new Backoff(RETRY_MS, MAX_RETRY_MS),
    });
    return true;
  }

  /** Connects at once instead of waiting out a backoff. Answers whether it does. */
  retryNow(): boolean {
    const reconnect = this.kiroraWait ? undefined : this.reconnectNow;
    reconnect?.();
    this.evaluate();
    return !!reconnect;
  }

  private get isEnded(): boolean {
    return this.ended.signal.aborted;
  }

  /** The stream is gone: no tab confirms with its id until the next one connects. */
  private disconnected(): void {
    this.streamId = undefined;
    this.inbox.reachable(false);
    this.post({ type: 'disconnected' });
  }

  private post(message: TabNews): void {
    this.channel?.postMessage({ ...message, subject: this.user.subject });
  }

  private onTabMessage(message: TabMessage): void {
    if (this.isEnded || message.subject !== this.user.subject) {
      return;
    }
    switch (message.type) {
      case 'hello':
        // A new tab: the stream's tab tells it what it holds. Until the stream is up, the
        // new tab hears with the others, at `ready`.
        if (this.leader && this.streamId) {
          this.post({
            type: 'connected',
            streamId: this.streamId,
            serverTime: Date.now() + this.clockOffset,
          });
          this.share();
        } else if (this.leader && this.inbox.downSince !== undefined) {
          this.post({ type: 'disconnected' });
        }
        return;
      case 'connected':
        this.connected(message);
        this.inbox.reachable(true);
        return;
      case 'disconnected':
        this.streamId = undefined;
        this.inbox.reachable(false);
        return;
      case 'retry':
        this.retryNow();
        return;
      case 'ready':
        this.keepVersion(message.stateVersion);
        return;
      case 'delivery':
        this.receive(message.delivery, false);
        return;
      case 'inbox':
        // Only what this tab asked for: it may hold older pages the other doesn't.
        if (this.inboxAsked) {
          this.inboxAsked = false;
          this.inbox.restore(message.snapshot);
        }
        return;
      case 'inboxEvent':
        // Before the whole inbox arrives there's nothing right to apply it to.
        if (!this.inboxAsked) {
          this.onInboxEvent(message.name, message.data);
        }
        return;
      case 'recall':
        this.recall(message.dispatchId);
        return;
      case 'closed':
        // Closed in another tab, or recalled: gone from this one too, keeping what the
        // customer answered.
        this.shown.get(message.messageId)?.remove(true);
        if (this.drop(message.messageId)) {
          this.save();
        }
        return;
    }
  }

  /**
   * Tells the other tabs all this one holds, then the version that describes it, as the
   * stream does. Each keeps only what's new to it.
   */
  private share(): void {
    for (const { raw } of this.held.values()) {
      this.post({ type: 'delivery', delivery: raw });
    }
    const snapshot = this.inbox.snapshot();
    if (snapshot) {
      this.post({ type: 'inbox', snapshot });
    }
    if (this.stateVersion !== undefined) {
      this.post({ type: 'ready', stateVersion: this.stateVersion });
    }
  }

  /** An inbox event, from the stream or the tab that holds it. */
  private onInboxEvent(name: InboxEventName, data: Record<string, unknown>): void {
    switch (name) {
      case 'connected':
        return this.inbox.connected(data);
      case 'inbox':
        return this.inbox.receive(data);
      case 'inboxState':
        return this.inbox.state(data);
      case 'ready':
        return this.inbox.ready();
    }
  }

  /** Forgets a message, wherever it's noted. Answers whether it was held. */
  private drop(messageId: string): boolean {
    this.onDemand.delete(messageId);
    this.resumes.delete(messageId);
    this.partWay.delete(messageId);
    this.redrawn.delete(messageId);
    this.timing.forget(messageId);
    return this.held.delete(messageId);
  }

  /** The visitor token to hand over is the one stored, not a newer visitor's. */
  private visitorTokenStored(): boolean {
    const key = STORAGE_KEYS.visitorToken(this.deps.api.namespace);
    return (
      !!this.adoptVisitorToken &&
      this.deps.siteStorage.getItem(key) === this.adoptVisitorToken
    );
  }

  /** The visitor this user was is handed over, or signed out with them. */
  forgetVisitor(): void {
    if (this.visitorTokenStored()) {
      this.deps.siteStorage.removeItem(
        STORAGE_KEYS.visitorToken(this.deps.api.namespace),
      );
    }
    this.adoptVisitorToken = undefined;
  }

  /** Holds the stream until the session ends, reconnecting as clause 14.4 and Kirora ask. */
  private async runStream(): Promise<void> {
    const backoff = new Backoff(RECONNECT_MS, MAX_RETRY_MS);
    while (!this.isEnded) {
      // A visitor connects only with consent, which another tab may have withdrawn.
      if (this.user.visitor && !this.deps.trackingAllowed()) {
        this.hooks.consentGone();
        return;
      }
      const { user } = this;
      // Aborted by end(), or when the stream goes quiet.
      const attempt = (this.attempt = new AbortController());
      let quiet: ReturnType<typeof setTimeout> | undefined;
      const heard = () => {
        clearTimeout(quiet);
        quiet = setTimeout(() => attempt.abort(), QUIET_MS);
      };
      let asked: number | undefined;
      let connectedAt: number | undefined;
      try {
        this.placements.find();
        this.connectHref = location.href;
        const response = await this.deps.api.openStream(
          '/in-app/connect',
          () => ({
            sdk: this.placements.sdkDetails(),
            stateVersion: this.stateVersion,
            ...(user.visitor
              ? { visit: visitNow(this.deps.siteStorage, this.deps.api.namespace) }
              : {}),
            // Handed over only while tracking consent, which it needed, still stands, and
            // it's still the one stored: another tab may have handed it over already.
            ...(this.deps.trackingAllowed() && this.visitorTokenStored()
              ? { visitorToken: this.adoptVisitorToken }
              : {}),
          }),
          user,
          attempt.signal,
        );
        heard();
        await readEvents(
          response.body!,
          (event) => {
            if (event.name === 'connected') {
              connectedAt = Date.now();
              // The visitor came with this sign-in: their token is spent.
              this.forgetVisitor();
            }
            asked = this.onStreamEvent(event) ?? asked;
          },
          heard,
        );
      } catch (error) {
        if (this.isEnded) {
          break;
        }
        if (!this.handleStreamError(error, user)) {
          this.stopped = true;
          this.disconnected();
          // Nothing shows without a stream: what waits for one gives up.
          this.wakeWaiters();
          // Turned off for the workspace: the saved inbox and messages go too.
          if (isTurnedOff(error)) {
            this.hooks.turnedOff();
          }
          return;
        }
        asked = retryAfterOf(error) || asked;
      } finally {
        clearTimeout(quiet);
        attempt.abort();
        this.lastConnectAt = Date.now();
        // Only a stream that stayed up counts as working: one a proxy drops as soon as
        // it opens still waits longer each time.
        if (connectedAt !== undefined && Date.now() - connectedAt >= STABLE_STREAM_MS) {
          backoff.reset();
        }
      }
      if (this.isEnded) {
        break;
      }
      // Nothing for this visitor here yet: connect again on the next page, not before.
      // Meanwhile another tab, on a page of its own, may take the stream.
      if (this.pendingHref !== undefined && this.waitToLead) {
        const lead = this.waitToLead;
        this.reconnectOnPage = () => {
          this.reconnectOnPage = undefined;
          if (!this.isEnded) {
            lead();
          }
        };
        this.leader = false;
        // The page may have changed while Kirora was answering.
        this.evaluate();
        return;
      }
      if (this.pendingHref !== undefined) {
        await new Promise<void>((resolve) => {
          this.reconnectOnPage = resolve;
          this.evaluate();
        });
        this.reconnectOnPage = undefined;
        continue;
      }
      this.disconnected();
      const wait =
        asked === undefined ? backoff.nextWait() : Math.min(asked, MAX_TIMER_MS);
      this.kiroraWait = asked !== undefined;
      // Ended early by end(), or by coming back online.
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, wait);
        this.reconnectNow = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      this.reconnectNow = undefined;
      this.kiroraWait = false;
    }
  }

  /** Whether to connect again after `error`, as `user`; tells the app of a failed token. */
  private handleStreamError(error: unknown, user: SignedInUser): boolean {
    const { identity, log } = this.deps;
    if (isUserTokenError(error)) {
      // The app's token route failed this time: asked again later, as events are.
      identity.authFailed(user, 'fetch_failed');
      return true;
    }
    if (isTokenRefusal(error)) {
      // Signed in again meanwhile: the new token hasn't been tried.
      if (user !== this.user) {
        return true;
      }
      identity.authFailed(user, 'refused');
    } else if (isTurnedOff(error)) {
      // Turned off for the workspace: not asked again in this browser session.
      try {
        tabStorage()?.setItem(STORAGE_KEYS.inAppDisabled(this.deps.api.namespace), '1');
      } catch {
        // Unavailable: asked again at the next sign-in.
      }
      log('debug', 'In-app messages are off for this workspace');
      // Nothing of in-app's is kept meanwhile, but answers still to be sent.
      cleanInApp(this.deps.storage, this.deps.siteStorage, this.deps.api.namespace, {
        inAppOff: true,
      });
    } else if (isApiError(error) && error.status === 400 && error.code) {
      // Refused for this SDK's version or the request's form: asking again won't help.
      log('error', "Kirora refused this SDK's in-app connection", error);
    } else {
      log('debug', 'In-app stream closed; reconnecting', error);
      return true;
    }
    return false;
  }

  /** One event from the stream. Answers the wait Kirora asked for, if it asked. */
  private onStreamEvent(event: StreamEvent): number | undefined {
    const data = () => parseObject(event.data);
    switch (event.name) {
      case 'connected': {
        const { streamId, serverTime } = data();
        const news: Connected = {
          type: 'connected',
          streamId: String(streamId),
          serverTime: Date.parse(String(serverTime)),
        };
        this.connected(news);
        this.post(news);
        // Its own inbox is Kirora's from here on: another tab's isn't waited for.
        this.inboxAsked = false;
        this.fromStream('connected', data());
        return undefined;
      }
      // After the initial messages: the version that describes them, kept only now, so a
      // stream cut short leaves no version for messages never received.
      case 'ready': {
        const { stateVersion } = data();
        // Before the version is kept, so it's saved with the entries it describes.
        this.fromStream('ready', {});
        if (typeof stateVersion === 'number') {
          this.keepVersion(stateVersion);
        }
        // Whole, for a tab that opened while the stream was down: when nothing changed,
        // Kirora sends no messages again.
        this.share();
        return undefined;
      }
      case 'inbox':
      case 'inboxState':
        this.fromStream(event.name, data());
        return undefined;
      case 'delivery':
        if (this.receive(event.data, true)) {
          this.post({ type: 'delivery', delivery: event.data });
        }
        return undefined;
      case 'recall': {
        const { dispatchId } = data();
        if (typeof dispatchId === 'string') {
          this.recall(dispatchId);
          // Another tab may hold one this tab doesn't, shown there on demand.
          this.post({ type: 'recall', dispatchId });
        }
        return undefined;
      }
      case 'reconnect': {
        const { delayMs } = data();
        return typeof delayMs === 'number' ? delayMs : undefined;
      }
      case 'visitorPending':
        // The page Kirora was asked about: the customer may have moved on since.
        this.pendingHref = this.connectHref;
        return undefined;
      default:
        return undefined;
    }
  }

  /** An inbox event from the stream, for this tab and the others. */
  private fromStream(name: InboxEventName, data: Record<string, unknown>): void {
    this.onInboxEvent(name, data);
    this.post({ type: 'inboxEvent', name, data });
  }

  private connected({ streamId, serverTime }: Connected): void {
    this.streamId = streamId;
    // Found while Connect was under way: not in what it sent.
    this.placements.send();
    this.syncClock(serverTime);
    this.wakeWaiters();
    this.evaluate();
  }

  /** Keeps the version that describes the messages held, saved with them. */
  private keepVersion(stateVersion: number): void {
    if (stateVersion !== this.stateVersion) {
      this.stateVersion = stateVersion;
      this.save();
    }
  }

  /** Kirora's time (epoch ms), from its latest answer: sets the clock offset (3.2). */
  private syncClock(serverTime: number): void {
    if (!Number.isNaN(serverTime)) {
      this.clockOffset = serverTime - Date.now();
      this.clockKnown = true;
    }
  }

  /**
   * A delivery from the stream (clause 14.2). Only the stream's tab reports one it can't
   * show, so it's reported once. Answers whether it's held.
   */
  private receive(raw: string, reportRejected: boolean): boolean {
    const checked = checkDelivery(raw, this.deps.allowed);
    if (checked.kind !== 'ok') {
      if (reportRejected) {
        this.reportRejected(raw, checked);
      }
      return false;
    }
    if (!this.hold(checked.delivery, raw)) {
      return false;
    }
    // Shown only while the page is visible: the log tells a hidden page's wait apart.
    this.deps.log(
      'debug',
      `In-app message ${checked.delivery.messageId} received; page ${document.visibilityState}`,
    );
    this.updateSoon();
    return true;
  }

  /** Saves and evaluates once for messages that arrive together, rather than each. */
  private updateSoon(): void {
    if (this.updateDue) {
      return;
    }
    this.updateDue = true;
    queueMicrotask(() => {
      this.updateDue = false;
      this.save();
      this.evaluate();
    });
  }

  /** Reports a delivery that can't be shown, if its identifiers can be read. */
  private reportRejected(
    raw: unknown,
    checked: Exclude<DeliveryCheck, { kind: 'ok' }>,
  ): void {
    const json = (typeof raw === 'string' ? parseObject(raw) : raw) as Record<
      string,
      unknown
    > | null;
    const { messageId, revision, dispatchId } = json ?? {};
    if (typeof messageId !== 'string' || typeof revision !== 'number') {
      this.deps.log('debug', 'In-app message could not be read');
      return;
    }
    this.report(
      checked.kind === 'invalid'
        ? { messageId, revision, type: 'failed', reason: 'invalid' }
        : { messageId, revision, type: 'unsupported', feature: checked.feature },
      typeof dispatchId === 'string' ? dispatchId : undefined,
    );
  }

  /**
   * Makes `report` and tells the site's listeners (clause 15.6). Without tracking consent
   * what the customer saw or did is neither kept nor sent, but the listeners still hear
   * it. `own`: a click that saves a choice to the contact.
   */
  private report(report: NewReport, dispatchId: string | undefined, own = false): void {
    if (!isTracking(report, own) || this.deps.trackingAllowed()) {
      this.reports.add(
        this.user,
        { reportId: uuid(), occurredAt: new Date().toISOString(), ...report },
        own,
      );
    }
    const signal = dispatchId === undefined ? undefined : signalOf(report, dispatchId);
    if (signal) {
      const extras = (
        this.shown.get(report.messageId)?.delivery ??
        this.held.get(report.messageId)?.delivery
      )?.extras;
      this.deps.signal(extras ? { ...signal, extras } : signal);
    }
  }

  /**
   * Shows the waiting delivery that comes first, if there's room and the page is visible
   * (clause 14.3).
   */
  evaluate(): void {
    // A visitor waiting for a page with something to see: this may be it, at most one
    // connect every 2 seconds.
    if (this.reconnectOnPage && location.href !== this.pendingHref) {
      const wait = this.lastConnectAt + VISITOR_RECONNECT_MS - Date.now();
      clearTimeout(this.pageTimer);
      if (wait > 0) {
        this.pageTimer = setTimeout(() => this.evaluate(), wait);
      } else {
        this.pendingHref = undefined;
        this.reconnectOnPage();
      }
    }
    clearTimeout(this.wakeTimer);
    // Ended: a Confirm or a page change that settles afterwards starts nothing again.
    if (this.isEnded) {
      return;
    }
    this.placements.find();
    this.placements.watch(
      [...this.held.values()].some(({ delivery: { display } }) =>
        Boolean(display.placementId ?? display.elementId),
      ),
    );
    // On a page its rules don't cover, a message on screen goes back to waiting for one
    // they do: a banner or inline message part way through then goes on from there, and
    // any other starts again. Not a modal or fullscreen one the customer has entered
    // something in, which stays (clause 14.6). One whose placement or element went, or was
    // swapped for another, goes back too.
    for (const shown of this.shown.values()) {
      const { delivery, stepId } = shown;
      const onPage = this.fitsPage(delivery, stepId);
      const anchor = anchorOf(delivery, stepId);
      if (
        !shown.finishing &&
        (!onPage || (anchor !== shown.anchor && !shown.waiting)) &&
        !(shown.entered && placeOf(delivery) === 'interrupting')
      ) {
        if (onPage && anchor && shown.displayed) {
          this.redrawn.add(delivery.messageId);
        }
        // Not if a newer revision has come since: that one starts from its first step.
        const isLatest = this.held.get(delivery.messageId)?.delivery === delivery;
        if (isBannerOrInline(delivery) && shown.isPartWay && isLatest) {
          this.partWay.set(delivery.messageId, shown);
        }
        shown.remove(false);
      }
    }
    if (this.isEnded || this.held.size === 0 || isPageHidden()) {
      return;
    }
    // One pass: expired messages go, the rest are ready now or later.
    const now = Date.now();
    let closed: Record<string, number> | undefined;
    let snoozed: Record<string, number> | undefined;
    const ready: HeldDelivery[] = [];
    let wakeAt = Infinity;
    let expired = false;
    for (const [id, held] of this.held) {
      const { delivery, notBefore } = held;
      // One on screen stays past its expiry while it holds answers (clause 14.6).
      if (this.shown.has(id)) {
        continue;
      }
      // Only once Kirora's clock is known: this device's may be ahead.
      if (this.clockKnown && delivery.expiresAt <= now + this.clockOffset) {
        this.drop(id);
        expired = true;
        // Never shown: the stream's tab reports it, naming a placement or element that
        // never appeared (clause 15.3).
        if (this.leader && !this.displayedThisSession().includes(id)) {
          const { messageId, revision, display } = delivery;
          const reason = held.appeared
            ? 'expired'
            : display.placementId
              ? 'placementMissing'
              : display.elementId
                ? 'elementMissing'
                : 'expired';
          this.report(
            { messageId, revision, type: 'failed', reason },
            delivery.dispatchId,
          );
        }
        continue;
      }
      // Woken at its expiry, to report it even if nothing else happens on the page.
      if (this.clockKnown) {
        wakeAt = Math.min(wakeAt, delivery.expiresAt - this.clockOffset);
      }
      if (id in (closed ??= this.readClosed())) {
        continue;
      }
      // Timing counts even while paused, waiting on Kirora (clauses 4.5 and 14.9), or
      // waiting for its placement or element.
      const stepId = this.nextStepId(delivery);
      const fits = this.fitsPage(delivery, stepId);
      const readyIn = this.onDemand.has(id) ? 0 : this.timing.readyIn(delivery, fits);
      // Its placement or element must be on the page (clause 14.3); the watcher looks
      // again when the page changes.
      const anchor = anchorOf(delivery, stepId);
      if (anchor === null) {
        // A tour resumed on a page of its own: its element has 5 seconds there too.
        if (this.resumes.has(id) && fits) {
          held.missingSince ??= now;
          const left = held.missingSince + ELEMENT_WAIT_MS - now;
          if (left > 0) {
            wakeAt = Math.min(wakeAt, now + left);
          } else {
            const { messageId, revision } = delivery;
            this.report(
              { messageId, revision, type: 'failed', reason: 'elementMissing', stepId },
              delivery.dispatchId,
            );
            this.resumes.set(id, { ended: true });
            expired = true;
          }
        } else {
          held.missingSince = undefined;
        }
        continue;
      }
      held.missingSince = undefined;
      if (anchor) {
        held.appeared = true;
      }
      snoozed ??= this.readSnoozed();
      const at = Math.max(notBefore, snoozed[id] ?? 0, now + readyIn);
      if (at > now) {
        // Woken again when a delay, or a wait Kirora or a failure set, ends.
        wakeAt = Math.min(wakeAt, at);
      } else {
        ready.push(held);
      }
    }
    if (expired) {
      this.save();
    }
    if (wakeAt < Infinity) {
      this.wakeTimer = setTimeout(
        () => this.evaluate(),
        Math.min(wakeAt - now, MAX_TIMER_MS),
      );
    }
    if (this.paused || !this.streamId || !navigator.onLine) {
      return;
    }
    // What the customer asked for goes before anything else waiting (correction 16).
    const asked = ({ delivery }: HeldDelivery) =>
      Number(this.onDemand.has(delivery.messageId));
    ready.sort(
      (a, b) =>
        asked(b) - asked(a) ||
        a.delivery.priority - b.delivery.priority ||
        a.order - b.order,
    );
    // The first ready message for each free place.
    for (const held of ready) {
      const place = placeOf(held.delivery);
      if (!this.busy.has(place)) {
        this.busy.add(place);
        this.confirmIn(place, held);
      }
    }
  }

  /** Confirms and shows `held` in `place`, then frees the place. */
  private confirmIn(place: string, held: HeldDelivery): void {
    const done = () => {
      this.busy.delete(place);
      this.evaluate();
    };
    // The channel exists only with Web Locks: tabs that share messages take turns.
    if (!this.channel) {
      void this.confirmAndShow(place, held).finally(done);
      return;
    }
    // One tab at a time confirms and shows a delivery (clause 3.3).
    webLocks()!
      .request(
        `kirora-in-app-show:${this.deps.api.namespace}:${held.delivery.messageId}`,
        { ifAvailable: true },
        async (lock) => {
          if (lock) {
            await this.confirmAndShow(place, held);
          } else {
            held.notBefore = Date.now() + RETRY_MS;
          }
        },
      )
      .catch(() => undefined)
      .finally(done);
  }

  /** Confirms `held` and does what Kirora answers. Resolves once it's settled or closed. */
  private async confirmAndShow(place: string, held: HeldDelivery): Promise<void> {
    const { delivery } = held;
    let answer: ConfirmAnswer | undefined;
    try {
      // Confirmed by Kirora as it answered: drawn at once, the first time. So is one part
      // way through, confirmed when it first showed.
      if (held.confirmed || this.partWay.has(delivery.messageId)) {
        held.confirmed = undefined;
        answer = { decision: 'show' };
      } else {
        this.deps.log('debug', `In-app message ${delivery.messageId} to confirm`);
        // The limit is for Kirora's answer: the app may take longer to give a new token.
        answer = await this.deps.api.request<ConfirmAnswer>(
          'POST',
          confirmPath(delivery.messageId),
          {
            body: { revision: delivery.revision, streamId: this.streamId },
            as: this.user,
            timeoutMs: CONFIRM_TIMEOUT_MS,
          },
        );
      }
    } catch (error) {
      this.deps.log(
        'debug',
        'In-app message could not be confirmed; trying again later',
        error,
      );
      held.notBefore = Date.now() + held.backoff.nextWait(retryAfterOf(error));
      return;
    }
    // Ended, or a newer revision arrived meanwhile: that one is confirmed next instead.
    if (this.isEnded || this.held.get(delivery.messageId) !== held) {
      return;
    }
    // An answer without a decision is a failed Confirm too.
    if (!answer) {
      held.notBefore = Date.now() + held.backoff.nextWait();
      return;
    }
    this.syncClock(Date.parse(answer.serverTime ?? ''));

    let shown = delivery;
    switch (answer.decision) {
      case 'show':
        break;
      case 'showRevised': {
        const checked = checkDelivery(answer.delivery, this.deps.allowed);
        if (checked.kind !== 'ok') {
          this.reportRejected(answer.delivery, checked);
          this.close(delivery);
          return;
        }
        shown = checked.delivery;
        held.delivery = shown;
        held.raw = JSON.stringify(answer.delivery);
        this.save();
        break;
      }
      case 'notYet': {
        // Kirora's time, read against Kirora's clock; never at once, even if it has passed.
        const retryAt = (Date.parse(answer.retryAt ?? '') || 0) - this.clockOffset;
        held.notBefore = Math.max(retryAt, Date.now() + RETRY_MS);
        return;
      }
      default:
        this.close(delivery);
        return;
    }
    // Paused meanwhile: shown once resumed, whose evaluate() finds it ready (14.9).
    if (this.paused) {
      return;
    }
    // Checked again just before drawing: the page may have changed (clause 14.3).
    if (
      isPageHidden() ||
      !this.fitsPage(shown) ||
      anchorOf(shown, this.nextStepId(shown)) === null
    ) {
      // Back to waiting, for the next page or the page's return.
      held.notBefore = Date.now() + RETRY_MS;
      return;
    }
    // A revision in another place, such as a banner revised into a modal, waits for
    // that place to be free, and is confirmed again then.
    const revisedPlace = placeOf(shown);
    if (revisedPlace !== place) {
      if (this.busy.has(revisedPlace)) {
        return;
      }
      this.busy.add(revisedPlace);
    }
    try {
      const snoozedFor = await this.show(shown);
      // Confirmed and drawn: the waits between failed tries start again from the shortest.
      held.backoff.reset();
      // Snoozed: Kirora is asked again once it's over, and answers when it shows.
      if (snoozedFor) {
        this.snooze(delivery.messageId, Date.now() + snoozedFor);
      }
    } catch (error) {
      // Not drawn: tried again later rather than at once, and later each time, so a page
      // that breaks drawing doesn't keep confirming.
      this.deps.log('error', 'In-app message could not be drawn', error);
      held.notBefore = Date.now() + held.backoff.nextWait();
    } finally {
      if (revisedPlace !== place) {
        this.busy.delete(revisedPlace);
      }
    }
  }

  /**
   * Draws `delivery` and reports what the customer does. Resolves once it's gone, with
   * how long it was snoozed for, if it was.
   */
  private show(delivery: Delivery): Promise<number | undefined> {
    // A banner or inline message is reported displayed once a visit (clause 15.2).
    const oncePerVisit = isBannerOrInline(delivery);
    // Back on its page after leaving it, it shows again without waiting (clause 14.3).
    this.timing.displayed(delivery.messageId);
    return new Promise((resolve) => {
      const display = new Display(delivery, {
        deps: this.deps,
        report: (report, own) => this.report(report, delivery.dispatchId, own),
        storeReports: () => this.reports.storeNow(),
        expiresIn: delivery.expiresAt - (Date.now() + this.clockOffset),
        displayedBefore:
          this.redrawn.delete(delivery.messageId) ||
          (oncePerVisit && this.displayedThisSession().includes(delivery.messageId)),
        noteDisplayed: () => {
          try {
            tabStorage()?.setItem(
              STORAGE_KEYS.inAppDisplayed(this.deps.api.namespace),
              JSON.stringify([...this.displayedThisSession(), delivery.messageId]),
            );
          } catch {
            // Without storage, it may be reported again on another page.
          }
        },
        gone: (closed, snoozedFor) => {
          this.shown.delete(delivery.messageId);
          if (closed) {
            this.close(delivery);
          }
          resolve(snoozedFor);
        },
        resume: this.resumeOf(delivery),
        continues: this.partWay.get(delivery.messageId),
        fits: (stepId) => this.fitsPage(delivery, stepId),
        keep: (resume) => {
          this.resumes.set(delivery.messageId, resume);
          this.save();
        },
        followOn: (componentId) =>
          void this.showNow(
            `/in-app/messages/${encodeURIComponent(delivery.messageId)}/follow-on`,
            { componentId },
          ).catch((error: unknown) =>
            this.deps.log('debug', 'In-app message could not be shown', error),
          ),
      });
      this.shown.set(delivery.messageId, display);
      this.partWay.delete(delivery.messageId);
    });
  }

  /** Messages reported displayed this session (clause 15.2). */
  private displayedThisSession(): string[] {
    const store = tabStorage();
    const ids =
      store && readJson(store, STORAGE_KEYS.inAppDisplayed(this.deps.api.namespace));
    return Array.isArray(ids) ? (ids as string[]) : [];
  }

  /** Kirora recalled a sending: every copy closes, on screen or not (clause 14.5). */
  private recall(dispatchId: string): void {
    // Not from the inbox: Kirora says so itself when its entry goes (`inboxState`).
    this.recalled.add(dispatchId);
    for (const { delivery } of this.held.values()) {
      if (delivery.dispatchId !== dispatchId) {
        continue;
      }
      const shown = this.shown.get(delivery.messageId);
      if (shown) {
        // Closes it for good, sending any answers on its step.
        shown.remove(true);
      } else {
        this.close(delivery);
      }
    }
  }

  /** `delivery` closed for good: no tab shows it again before it expires (14.2). */
  private close(delivery: Delivery): void {
    this.drop(delivery.messageId);
    this.save();
    const closed = this.readClosed();
    closed[delivery.messageId] = delivery.expiresAt;
    this.deps.storage.setItem(this.closedKey, JSON.stringify(closed));
    this.post({ type: 'closed', messageId: delivery.messageId });
  }

  /** Closed deliveries that haven't expired, by id. */
  private readClosed(): Record<string, number> {
    return this.readTimes(this.closedKey, Date.now() + this.clockOffset);
  }

  /**
   * Messages the customer snoozed, by id, and until when (epoch ms, this device's clock).
   * Kept on the device, for every tab and a reload: without tracking consent Kirora never
   * hears of the snooze.
   */
  private readSnoozed(): Record<string, number> {
    return this.readTimes(this.snoozedKey, Date.now());
  }

  /** Snoozes a message until `until`, or ends its snooze when that has passed. */
  private snooze(messageId: string, until: number): void {
    const snoozed = this.readSnoozed();
    if (until > Date.now()) {
      snoozed[messageId] = until;
    } else if (messageId in snoozed) {
      delete snoozed[messageId];
    } else {
      return;
    }
    this.deps.storage.setItem(this.snoozedKey, JSON.stringify(snoozed));
  }

  /** The times stored under `key`, by message id, without those up to `now`. */
  private readTimes(key: string, now: number): Record<string, number> {
    const times = (readJson(this.deps.storage, key) ?? {}) as Record<string, number>;
    for (const [id, at] of Object.entries(times)) {
      if (at <= now) {
        delete times[id];
      }
    }
    return times;
  }
}

/**
 * The signal a report makes (clause 15.6). Only a message that can't be shown fails: not
 * one that expired or lost an image.
 */
function signalOf(report: NewReport, dispatchId: string): InAppSignal | undefined {
  const ids = { messageId: report.messageId, dispatchId };
  switch (report.type) {
    case 'displayed':
      return { ...ids, type: 'shown' };
    case 'clicked':
      return { ...ids, type: 'clicked', componentId: report.componentId! };
    case 'dismissed':
      return { ...ids, type: 'dismissed' };
    case 'unsupported':
      return { ...ids, type: 'failed', reason: 'unsupported' };
    default:
      return report.reason === 'invalid' || report.reason === 'htmlFailed'
        ? { ...ids, type: 'failed', reason: report.reason }
        : undefined;
  }
}

/** `text` as a JSON object, or an empty one where it isn't JSON. */
function parseObject(text: string): Record<string, unknown> {
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** How long a stream stays up before its retries start again from the shortest wait. */
const STABLE_STREAM_MS = 30_000;

/**
 * The page and how the visitor came, for visitor campaigns: written the first time, so
 * a later page knows this browser came before.
 */
function visitNow(siteStorage: KeyValueStorage, namespace: string) {
  const key = STORAGE_KEYS.visited(namespace);
  const returning = siteStorage.getItem(key) !== null;
  if (!returning) {
    siteStorage.setItem(key, '1');
  }
  const referrer = urlOf(document.referrer);
  return {
    url: visitUrl(new URL(location.href)),
    ...(referrer ? { referrer: visitUrl(referrer) } : {}),
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    language: navigator.language,
    returning,
  };
}

/**
 * `url` as a visit gives it: never its fragment, which can hold a sign-in token, as with
 * events. One too long for Kirora goes without its query, or as its site alone.
 */
function visitUrl(url: URL): string {
  return [withoutFragment(url), url.origin + url.pathname, url.origin].find(
    (address) => address.length <= MAX_VISIT_URL,
  )!;
}
