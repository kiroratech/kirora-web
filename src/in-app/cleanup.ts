// What in-app messages leave on the device, cleaned up without the in-app code: at
// logout() and when tracking consent is withdrawn or refused, also while in-app is off
// or its code hasn't loaded ("Device cleanup after sign-out").

import { CrossTabWriter } from '../storage/cross-tab-writer.js';
import type { KeyValueStorage } from '../storage/device-storage.js';
import { STORAGE_KEYS } from '../storage/keys.js';

/**
 * Reports sent with or without tracking consent: what the customer entered, as a form
 * submission would be (owner decision, 17 Dec 2026), and that a survey closed once
 * answered. Without consent nothing else is sent, not even any other dismissal: the device remembers it, so the message stays closed there
 * (owner decision, 19 Dec 2026).
 */
const CONSENT_FREE_TYPES = ['answered', 'completed'];

/**
 * A report of what the customer saw or did: kept and sent only with tracking consent.
 * Without it, only what the customer entered is sent: answers, a choice a click saves, and
 * the close of an answered survey, which says no more than its answers do.
 */
export const isTracking = (
  { type, reason }: { type?: unknown; reason?: unknown },
  own: unknown = false,
): boolean =>
  !CONSENT_FREE_TYPES.includes(type as string) &&
  !(type === 'clicked' && own === true) &&
  !(type === 'dismissed' && reason === 'completed');

/** This tab's `sessionStorage`, or undefined where it can't be used. */
export function tabStorage(): Storage | undefined {
  try {
    return globalThis.sessionStorage;
  } catch {
    return undefined;
  }
}

/** A stored report, as it may be found: anything may have written the key. */
type StoredReport = {
  owner?: unknown;
  report?: { type?: unknown; reason?: unknown };
  own?: unknown;
} | null;

/** What to keep. */
export type CleanupReason =
  /**
   * The user signing out goes, or every user (`undefined`); never `stays`, who has signed
   * in since. What this tab saved goes unless it's theirs: nobody else is here now.
   */
  | { signingOut: string | undefined; stays?: string }
  /** Tracking consent withdrawn or refused: what the customer entered, and no visitor's. */
  | { tracking: false }
  /** In-app is off: only answers still waiting to be sent. */
  | { inAppOff: true };

const isVisitor = (owner: unknown) =>
  typeof owner === 'string' && owner.startsWith('visitor:');

/**
 * Cleans in-app storage for `keep`. Reports that can't be read go whole, and with them
 * the messages, inbox and closed ids saved beside them: nothing of a user's stays that
 * can't be told apart.
 */
export function cleanInApp(
  storage: KeyValueStorage,
  siteStorage: KeyValueStorage,
  namespace: string,
  keep: CleanupReason,
): void {
  const key = STORAGE_KEYS.inAppReports(namespace);
  const remove = (from: KeyValueStorage | undefined, name: string) => {
    try {
      from?.removeItem(name);
    } catch {
      // Storage that can't be used holds nothing to clean.
    }
  };
  const session = tabStorage();
  const stateKey = STORAGE_KEYS.inAppState(namespace);
  // Whatever the reason, a visitor's messages go: they return with the next connect.
  remove(session, STORAGE_KEYS.inAppVisitorState(namespace));
  let stored: unknown;
  try {
    stored = JSON.parse(storage.getItem(key) ?? '[]');
  } catch {
    stored = undefined;
  }
  if (!Array.isArray(stored)) {
    remove(storage, key);
    remove(storage, STORAGE_KEYS.revision(key));
    remove(storage, STORAGE_KEYS.inAppClosed(namespace));
    remove(storage, STORAGE_KEYS.inAppSnoozed(namespace));
    remove(session, stateKey);
    stored = [];
  }
  const reports = stored as StoredReport[];
  const kept = reports.filter((entry) =>
    'signingOut' in keep
      ? keep.signingOut === undefined
        ? isVisitor(entry?.owner) || (!!keep.stays && entry?.owner === keep.stays)
        : entry?.owner !== keep.signingOut
      : !isTracking(entry?.report ?? {}, entry?.own) &&
        ('inAppOff' in keep || !isVisitor(entry?.owner)),
  );
  if (kept.length !== reports.length) {
    const writer = new CrossTabWriter(storage, key);
    writer.immediately(() => {
      writer.wrote();
      if (kept.length) {
        storage.setItem(key, JSON.stringify(kept));
      } else {
        storage.removeItem(key);
      }
    });
  }
  // The messages and inbox a tab saved: anyone's but whoever is signed in now.
  if ('signingOut' in keep) {
    let saved: { subject?: unknown } | null = null;
    try {
      saved = JSON.parse(session?.getItem(stateKey) ?? 'null') as {
        subject?: unknown;
      } | null;
    } catch {
      // Unreadable: it goes.
    }
    if (!saved || !keep.stays || saved.subject !== keep.stays) {
      remove(session, stateKey);
    }
  } else {
    // A visitor's token and history need consent; with in-app off, nothing uses them.
    remove(siteStorage, STORAGE_KEYS.visitorToken(namespace));
    remove(siteStorage, STORAGE_KEYS.visited(namespace));
  }
  if ('inAppOff' in keep) {
    remove(session, stateKey);
    remove(storage, STORAGE_KEYS.inAppClosed(namespace));
    remove(storage, STORAGE_KEYS.inAppSnoozed(namespace));
    remove(session, STORAGE_KEYS.inAppTiming(namespace));
    remove(session, STORAGE_KEYS.inAppDisplayed(namespace));
  }
}
