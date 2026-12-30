// What in-app messages use of the rest of the SDK, passed in by `Kirora`.

import type { ClientApi } from '../api/client-api.js';
import type { Identity } from '../identity/identity.js';
import { type KeyValueStorage } from '../storage/device-storage.js';
import type { EventProperties, InAppAction, InAppSignal } from '../types.js';
import type { ColorMode } from './color-mode.js';
import type { Log } from '../utils/log.js';
import { type AllowedFeatures } from './delivery.js';

export type InAppDependencies = {
  /** Site storage: the visitor's token, shared across the site's subdomains. */
  siteStorage: KeyValueStorage;
  api: ClientApi;
  identity: Identity;
  storage: KeyValueStorage;
  log: Log;
  /** Light or dark, for messages and the inbox. */
  colorMode: ColorMode;
  /** Records an event through the SDK's queue, for the `track` action. */
  track: (name: string, properties?: EventProperties) => void;
  /** Whether tracking consent allows reports of what the customer saw or did now. */
  trackingAllowed: () => boolean;
  /** What the site allows a message to use. */
  allowed: AllowedFeatures;
  /**
   * Asks for push permission, if not yet asked, then records marketing consent if asked to
   * and granted (clause 9.7). Resolves once the prompt closes; never rejects.
   */
  requestPush: (marketingConsent: boolean) => Promise<void>;
  /** The `linkSchemes` option: schemes links may open besides `https`. */
  linkSchemes: readonly string[];
  /** Offers a link to the site's `handleDeepLink`: true if the site opened it itself. */
  openLink: (url: string) => boolean;
  /** Runs `performAction` through `handleInAppAction`: false if there's none or it threw. */
  runAction: (action: InAppAction) => boolean;
  /** Tells the site's `addInAppListener` listeners (clause 15.6). */
  signal: (signal: InAppSignal) => void;
  /** The inbox changed: for the site's `addInboxListener` listeners. */
  inboxChanged: () => void;
  /** The `inboxButton` option: false keeps Kirora's own inbox button off the page. */
  inboxButton: boolean;
};
