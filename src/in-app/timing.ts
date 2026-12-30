// When a waiting delivery is ready to display: after a delay, a scroll, the pointer
// leaving the page, or an event the site records (Message Format clause 4.5).

import { readJson, type KeyValueStorage } from '../storage/device-storage.js';
import { isPageHidden } from '../utils/page-hidden.js';
import { eventMatches, type Delivery } from './delivery.js';

/**
 * A delivery's delay: the time counted (ms) and since when, whether its event came, and
 * whether it was displayed, after which it stays ready (clause 14.3).
 */
type DelayClock = { counted: number; since?: number; triggered?: true; displayed?: true };

export class Timing {
  private readonly clocks = new Map<string, DelayClock>();
  /** The page timing was last checked on: scrolling and leaving are per page. */
  private page = '';
  /** How far down this page the customer has scrolled, in percent. */
  private scrolled = 0;
  /** The pointer has left this page through its top edge. */
  private exited = false;
  /** A delivery waits for a scroll, or for the pointer to leave, as last checked. */
  private forScroll = false;
  private forExit = false;
  private scrollTimer: ReturnType<typeof setTimeout> | undefined;

  /**
   * `storage` keeps the clocks while other pages of the site load in the session;
   * `changed` is told when something may have made a delivery ready.
   */
  constructor(
    private readonly storage: KeyValueStorage | undefined,
    private readonly key: string,
    private readonly changed: () => void,
  ) {
    const stored = storage ? readJson(storage, key) : undefined;
    if (stored && typeof stored === 'object') {
      for (const [id, clock] of Object.entries(
        stored as Record<string, Partial<DelayClock>>,
      )) {
        if (typeof clock?.counted === 'number') {
          this.clocks.set(id, {
            counted: clock.counted,
            ...(clock.triggered ? { triggered: true as const } : {}),
            ...(clock.displayed ? { displayed: true as const } : {}),
          });
        }
      }
    }
    addEventListener('scroll', this.onScroll, { passive: true });
    document.addEventListener('mouseout', this.onMouseOut);
    document.addEventListener('visibilitychange', this.onVisibility);
  }

  /**
   * How long until `delivery` is ready: 0 now, `Infinity` until something happens.
   * `onPage` is whether its page rules match the page now.
   */
  readyIn(delivery: Delivery, onPage: boolean): number {
    this.checkPage();
    const { delay, scrollPercent, exitIntent } = delivery.display;
    const { trigger } = delivery;
    let clock = this.clocks.get(delivery.messageId);
    // Displayed before: ready wherever its page rules match, without waiting again.
    if (clock?.displayed) {
      return onPage ? 0 : Infinity;
    }
    if (!trigger && delay === undefined) {
      if (!onPage) {
        return Infinity;
      }
      if (scrollPercent !== undefined) {
        this.scrolled = Math.max(this.scrolled, scrolledPercent());
        if (this.scrolled < scrollPercent) {
          this.forScroll = true;
          return Infinity;
        }
      } else if (exitIntent && !this.exited) {
        this.forExit = true;
        return Infinity;
      }
      return 0;
    }
    if (trigger) {
      // Its delay counts on any page once triggered, but it shows only where its page
      // rules match.
      if (!clock?.triggered) {
        return Infinity;
      }
    } else if (!onPage) {
      // Without a trigger, a page that doesn't match starts the count again.
      this.clocks.delete(delivery.messageId);
      return Infinity;
    }
    if (!clock) {
      clock = { counted: 0 };
      this.clocks.set(delivery.messageId, clock);
    }
    // Counted only while the page is visible, as time elapsed (clause 4.5).
    const now = performance.now();
    if (clock.since === undefined && !isPageHidden()) {
      clock.since = now;
    }
    const counted = clock.counted + (clock.since === undefined ? 0 : now - clock.since);
    const left = Math.max((delay ?? 0) - counted, 0);
    // Once its delay is over, a triggered message waits for a page its rules match;
    // until then its wait counts on any page.
    return left === 0 && !onPage ? Infinity : left;
  }

  /**
   * The site recorded an event: each of `waiting` with a trigger it meets is ready, after
   * any delay, for the rest of the session.
   */
  eventTracked(
    name: string,
    properties: Record<string, unknown>,
    waiting: Iterable<Delivery>,
  ): void {
    let met = false;
    for (const delivery of waiting) {
      const { trigger } = delivery;
      const clock = this.clocks.get(delivery.messageId);
      if (
        trigger?.event === name &&
        !clock?.triggered &&
        !clock?.displayed &&
        eventMatches(trigger.where, properties)
      ) {
        this.clocks.set(delivery.messageId, { counted: 0, triggered: true });
        met = true;
      }
    }
    if (met) {
      this.save();
      this.changed();
    }
  }

  /** `messageId` was displayed: it stays ready until it closes. */
  displayed(messageId: string): void {
    this.clocks.set(messageId, { counted: 0, displayed: true });
    this.save();
  }

  /** `messageId` closed: its clock goes. */
  forget(messageId: string): void {
    if (this.clocks.delete(messageId)) {
      this.save();
    }
  }

  /** Keeps the clocks for the next page: only ids and counts (clause 4.5). */
  save(): void {
    const now = performance.now();
    const stored: Record<string, DelayClock> = {};
    for (const [id, { counted, since, triggered, displayed }] of this.clocks) {
      stored[id] = {
        counted: counted + (since === undefined ? 0 : now - since),
        ...(triggered ? { triggered } : {}),
        ...(displayed ? { displayed } : {}),
      };
    }
    try {
      this.storage?.setItem(this.key, JSON.stringify(stored));
    } catch {
      // Without storage, a delay starts again on the next page.
    }
  }

  stop(): void {
    removeEventListener('scroll', this.onScroll);
    document.removeEventListener('mouseout', this.onMouseOut);
    document.removeEventListener('visibilitychange', this.onVisibility);
    clearTimeout(this.scrollTimer);
  }

  /** On another page, scrolling and leaving count from nothing. */
  private checkPage(): void {
    const page = location.pathname + location.search;
    if (page !== this.page) {
      this.page = page;
      this.exited = false;
      this.scrolled = 0;
    }
  }

  private readonly onScroll = () => {
    // Every 100 ms at most.
    this.scrollTimer ??= setTimeout(() => {
      this.scrollTimer = undefined;
      this.checkPage();
      const scrolled = scrolledPercent();
      if (Math.floor(scrolled) > Math.floor(this.scrolled)) {
        this.scrolled = scrolled;
        if (this.forScroll) {
          this.forScroll = false;
          this.changed();
        }
      }
    }, 100);
  };

  /** Leaving through the top edge: towards the tabs, the address bar or the back button. */
  private readonly onMouseOut = (event: MouseEvent) => {
    if (!event.relatedTarget && event.clientY <= 0) {
      this.checkPage();
      this.exited = true;
      if (this.forExit) {
        this.forExit = false;
        this.changed();
      }
    }
  };

  /** Delays stop while the page is hidden. */
  private readonly onVisibility = () => {
    if (!isPageHidden()) {
      return;
    }
    const now = performance.now();
    for (const clock of this.clocks.values()) {
      if (clock.since !== undefined) {
        clock.counted += now - clock.since;
        clock.since = undefined;
      }
    }
    this.save();
  };
}

/** How far down the page the bottom of the viewport is, in percent. */
function scrolledPercent(): number {
  const height = document.documentElement.scrollHeight;
  return height <= innerHeight ? 100 : ((scrollY + innerHeight) / height) * 100;
}
