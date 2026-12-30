/**
 * The SDK's public types: everything an app passes in or gets back. Kept together so the
 * contract, shared with Kirora's other client SDKs, is reviewed in one place.
 */

export type KiroraOptions = {
  /** The workspace's public key, `kirora_pk_…`, from Developer → SDK in the dashboard. */
  clientKey: string;
  /**
   * Asks your server for a signed user token. Called by `identify()` without a token, a
   * minute before the token's `exp` (and as the page is shown again past that), and when
   * Kirora refuses one. Throw if it fails, or answer `null` when there's no token: either
   * way it counts as a failed fetch (a `UserTokenError`), and queued events are kept.
   */
  fetchUserToken?: () => Promise<string | null | undefined>;
  /**
   * Called when the signed-in user's token fails in the background, where no method call
   * would tell you: `fetch_failed` (`fetchUserToken` threw, answered no token or timed
   * out) or `refused` (Kirora refused it and no fresh one was accepted). A failed early
   * refresh is retried until the token expires, and reported only if a refresh still
   * fails then or Kirora refuses it. Once per failure, until a request with the user's
   * token succeeds or `identify()` is called. Called on its own, and only if that user is
   * still signed in: never after `destroy()` or another sign-in, while `logout()` signs
   * the user out, or for a failure a method rejects with. Sign the user out, or ask them
   * to sign in again.
   */
  onAuthenticationFailed?: (reason: AuthenticationFailureReason) => void;
  /** Enables web push. Pass `true` for the defaults. */
  push?: true | KiroraPushOptions;
  /**
   * `false` turns in-app messages off on this site, and `{ startPaused: true }` starts
   * them paused until `resumeInApp()`. Otherwise the workspace's setting decides: the SDK
   * connects once a user is signed in, and stops until this tab closes if the workspace
   * has in-app messages turned off.
   */
  inApp?:
    | boolean
    | {
        startPaused?: boolean;
        /**
         * Shows in-app messages to visitors before they sign in, once they've said yes
         * to tracking with `setTrackingConsent(true)`: a token Kirora gives is kept on
         * the site, and their history comes with them when they sign in. Needs a plan
         * with website visitors.
         */
        visitors?: boolean;
      };
  /**
   * Lets in-app messages with custom HTML run on this site, in a sandboxed frame. Off by
   * default: such a message is reported unsupported and not shown. Browsers that can't
   * tell a customer's tap inside the frame (Safari before 16.4, Firefox before 120) don't
   * show it either.
   */
  allowCustomHtml?: boolean;
  /**
   * `false` stops the SDK drawing Kirora's own inbox button, for a site with its own
   * button (see `openInbox()`) or its own list (see `getInboxMessages()`). Where the
   * button goes and its icon are the workspace's inbox settings: inside the element
   * marked `data-kirora-inbox`, or floating in a corner of the page.
   */
  inboxButton?: boolean;
  /**
   * Restyles Kirora's inbox button and panel. Each value set here wins over your
   * workspace's theme and inbox settings in Kirora; anything left out keeps them. An
   * invalid value is ignored, with an error logged, and the rest still apply. It changes
   * only the inbox, never in-app messages. Change it later with `setInboxTheme()`.
   */
  inboxTheme?: KiroraInboxTheme;
  /**
   * How in-app messages and the inbox are drawn: `light` (the default) and `dark` are
   * always that, whatever the visitor's device; `system` follows the device. Change it
   * later with `setColorScheme()`, such as from your site's own dark mode switch.
   */
  colorScheme?: ColorScheme;
  /**
   * Called with an in-app message's link (`https`, or a scheme in `linkSchemes`) when the
   * customer activates it, before the message's later actions. Return `true` if your app
   * opened it itself, such as a single-page app moving to its own route. Otherwise the
   * SDK opens it in the current tab, after the message's other actions.
   */
  handleDeepLink?: (url: string) => boolean;
  /**
   * Schemes an in-app message's links may open besides `https`, such as `mailto`. A link
   * with another scheme isn't opened, and the message's later actions don't run. `http`,
   * `javascript`, `data`, `file`, `blob`, `content` and `intent` are never opened, even
   * if listed.
   */
  linkSchemes?: string[];
  /**
   * Called when an in-app message runs an action your app agreed with the message's
   * author, such as opening your chat. Without it the action fails and the message stays
   * open, unless it closes itself.
   */
  handleInAppAction?: (action: InAppAction) => void;
  /** Tracks `Page Viewed` on every page, including SPA navigations. Off by default. */
  trackPageViews?: boolean;
  /**
   * Tracks `Session Started` and adds `context.sessionId` to every event. On by default.
   * A session ends after 30 minutes without activity.
   */
  trackSessions?: boolean;
  /** Don't track or store anything until `setTrackingConsent(true)`, e.g. in the EU/UK. */
  requireTrackingConsent?: boolean;
  /** Defaults to `error`. `debug` also logs how many events were sent, and retries. */
  logLevel?: LogLevel;
  /**
   * Kirora's address, for staging or a private deployment, with its path if it has one:
   * the SDK adds `/client/v1` after it. Each address keeps its own queue, session, device
   * id and consent. Defaults to `https://api.kirora.io`.
   */
  apiUrl?: string;
  /**
   * Redacts or drops an event before it's stored or sent: called once per event,
   * automatic ones included, with a copy of its name, properties and context. Return the
   * event with fields changed or removed, or `null` to drop it. It must answer at once:
   * an error, a promise or values JSON can't hold drop the event. The name, time and
   * idempotency key stay the SDK's.
   */
  beforeSend?: (event: BeforeSendEvent) => BeforeSendEvent | null;
};

/** An event as `beforeSend` sees it: a copy, so changing it changes nothing else. */
export type BeforeSendEvent = {
  name: string;
  properties: EventProperties;
  /** The page, session, device, locale and campaign the SDK collected. */
  context: Record<string, unknown>;
};

/** Why `onAuthenticationFailed` was called. Same values on every Kirora SDK. */
export type AuthenticationFailureReason = 'fetch_failed' | 'refused';

/**
 * Hears a tap on a Kirora push or one of its buttons, with the push's `data`, after the
 * tap was reported. The tap's link (if any) opens first.
 */
export type NotificationClickListener = (data: Record<string, string>) => void;

/** An action an in-app message asks your app to run, for `handleInAppAction`. */
export type InAppAction = {
  /** The name agreed with the message's author. */
  action: string;
  /** Any detail passed with it. */
  value?: string;
  messageId: string;
  dispatchId: string;
};

/**
 * What happened to an in-app message, as `addInAppListener` hears it: never what it
 * says or the customer's answers.
 */
export type InAppSignal = {
  messageId: string;
  dispatchId: string;
  /** The message's keys and words for your own code, if it has any. */
  extras?: Record<string, string>;
} & (
  | { type: 'shown' }
  | { type: 'clicked'; componentId: string }
  | { type: 'dismissed' }
  | { type: 'failed'; reason: 'invalid' | 'htmlFailed' | 'unsupported' }
);

/** Hears what happens to in-app messages. It can't change what the SDK does. */
export type InAppListener = (signal: InAppSignal) => void;

/**
 * A message in the customer's inbox. A site drawing its own list must show every title
 * and body whole.
 */
export type InboxMessage = {
  messageId: string;
  dispatchId: string;
  title: string;
  body?: string;
  /** A small square icon, drawn 40 by 40 at the start of the message; decorative. */
  iconUrl?: string;
  /** A picture, drawn wide under the words, as in a push; decorative. */
  imageUrl?: string;
  /**
   * Where the message itself leads, if anywhere. Links here and on buttons are https or
   * one of your `linkSchemes`; any other is left out.
   */
  actionUrl?: string;
  /** The first is the primary button, the second the secondary one. */
  buttons?: { title: string; url: string }[];
  /** When it was sent, as an ISO 8601 date and time. */
  sentAt: string;
  read: boolean;
  /**
   * Whether `deleteInboxMessage()` may delete it: your workspace allows deleting and it
   * isn't transactional. Show Delete only when true.
   */
  deletable: boolean;
};

/** The inbox as `addInboxListener` hears it: at once, then on every change. */
export type InboxState = {
  /** Unread messages in the whole inbox, including older ones not loaded yet. */
  unreadCount: number;
  messages: InboxMessage[];
  /** Older messages exist than those in `messages`: `fetchNextInboxPage()` loads them. */
  hasMore: boolean;
};

export type InboxListener = (state: InboxState) => void;

/** The VAPID key and other app settings come from Kirora. */
export type KiroraPushOptions = {
  /** Only needed if the workspace has more than one web push app. */
  pushAppId?: string;
  /** Your service worker. Defaults to `/kirora-sw.js`. Must be on your own origin. */
  serviceWorkerUrl?: string;
};

/** The answer to `requestPushPermission()`. Same values on every Kirora SDK. */
export type PushPermission = 'granted' | 'denied' | 'unanswered' | 'unsupported';

/**
 * The answer to `getPushStatus()`. Same values on every Kirora SDK. The browser's
 * permission comes first; with it granted, `enabled` when this browser is registered for
 * the signed-in user.
 */
export type PushStatus = 'enabled' | 'disabled' | 'denied' | 'unanswered' | 'unsupported';

/** The `colorScheme` option: `system` follows the visitor's device. */
export type ColorScheme = 'light' | 'dark' | 'system';

/** The `inboxTheme` option: how Kirora's inbox looks, over your workspace's theme. */
export type KiroraInboxTheme = {
  /**
   * Any of the theme's colour names, such as `background`, `text`, `accent`,
   * `buttonText`, `mutedText` or `error`. Each is a hex colour (`#rgb`, `#rrggbb`
   * or `#rrggbbaa`) for both modes, or `{ light, dark }`.
   */
  colors?: Record<string, string | { light: string; dark: string }>;
  /** A font your page already loads, such as `'Inter'`. */
  fontFamily?: string;
  /** In pixels, 12 to 20. */
  baseFontSize?: number;
  /** In pixels, 0 to 64. The panel's corners are this plus 4. */
  borderRadius?: number;
  /** In pixels, 320 to 640. Below 640 pixels of screen the panel fills it. */
  panelWidth?: number;
  shadow?: 'none' | 'small' | 'large';
  /** For an inbox drawn differently from the messages; left out, it's as `colorScheme`. */
  mode?: ColorScheme;
};

export type LogLevel = 'none' | 'error' | 'debug';

/** An event's properties. They must be JSON: values JSON can't hold are dropped. */
export type EventProperties = Record<string, unknown>;
