// The places a site marks for messages to show in: listed for Kirora's editor (Message
// Format clause 13.1), and watched while a message waits for one (clause 14.3).

import type { Log } from '../utils/log.js';
import { SDK_VERSION } from '../version.js';
import { FORMAT, ID_PATTERN } from './delivery.js';

/** Kirora takes at most this many in the SDK details. */
const MAX_PLACEMENTS = 200;

type PlacementsDependencies = {
  /** Sends the SDK details now, or `undefined` while not connected. */
  put: (sdkDetails: unknown) => Promise<unknown> | undefined;
  /** An element was added, marked or removed: a message may show, or have to go. */
  changed: () => void;
  log: Log;
};

/**
 * Calls `changed` when elements come or go, or one of `attributes` changes, at most every
 * 250 ms. Returns what stops it.
 */
export function watchDocument(changed: () => void, attributes?: string[]): () => void {
  if (typeof MutationObserver !== 'function') {
    return () => undefined;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const observer = new MutationObserver(() => {
    timer ??= setTimeout(() => {
      timer = undefined;
      changed();
    }, 250);
  });
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributeFilter: attributes,
  });
  return () => {
    clearTimeout(timer);
    observer.disconnect();
  };
}

export class Placements {
  /** The names found on this tab's pages. */
  private readonly found = new Set<string>();
  /** How many of them Kirora has been sent, by a Connect or since. */
  private sent = 0;
  private stopWatching: (() => void) | undefined;

  constructor(private readonly deps: PlacementsDependencies) {}

  /** The SDK details object (clause 13.1), about to be sent. */
  sdkDetails(): Record<string, unknown> {
    this.sent = this.found.size;
    return {
      platform: 'web',
      sdkVersion: SDK_VERSION,
      format: FORMAT,
      placements: [...this.found],
    };
  }

  /**
   * Notes the placements on the page. Kirora hears of a new one at once while connected,
   * or at the next Connect otherwise.
   */
  find(): void {
    for (const element of document.querySelectorAll?.('[data-kirora-placement]') ?? []) {
      const name = (element as HTMLElement).dataset.kiroraPlacement ?? '';
      // A site may name one per product: past what Kirora takes, the rest aren't listed.
      if (ID_PATTERN.test(name) && this.found.size < MAX_PLACEMENTS) {
        this.found.add(name);
      }
    }
    this.send();
  }

  /** Sends any Kirora hasn't been sent, while connected. */
  send(): void {
    if (this.found.size <= this.sent) {
      return;
    }
    const { sent } = this;
    const sending = this.deps.put(this.sdkDetails());
    if (!sending) {
      this.sent = sent;
      return;
    }
    sending.catch((error: unknown) =>
      this.deps.log(
        'debug',
        'In-app placements not sent; sent at the next connect',
        error,
      ),
    );
  }

  /**
   * While `needed`, tells when elements are added, marked or removed, at most every
   * 250 ms: only while a message is for a placement or element.
   */
  watch(needed: boolean): void {
    if (!needed) {
      this.stopWatching?.();
      this.stopWatching = undefined;
      return;
    }
    this.stopWatching ??= watchDocument(this.deps.changed, [
      'data-kirora-placement',
      'data-kirora-element',
    ]);
  }
}
