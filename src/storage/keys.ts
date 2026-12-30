/**
 * Every name the SDK stores under, in `localStorage` and (as `kirora_…`) in cookies. The
 * README's "What the SDK stores" lists the same; keep the two in step.
 *
 * `namespace` is the workspace and API deployment (`<client key>@<api host and path>`), so
 * two clients on one site never share a queue, session, device id or choice.
 */
/** Every SDK key starts with this, and none of the site's should. */
export const STORAGE_KEY_PREFIX = 'kirora:';

export const STORAGE_KEYS = {
  /** Events waiting to be sent. */
  events: (namespace: string) => `kirora:events:${namespace}`,
  /**
   * How many times `key` (the events or the in-app reports) was written, so a tab can
   * tell its copy is up to date.
   */
  revision: (key: string) => `${key}:revision`,
  /** Who this browser was last registered for push as. */
  pushRegistration: (namespace: string) => `kirora:push-registration:${namespace}`,
  /**
   * This browser's device secret, made once, as long-lived as its device id: it lets the
   * browser be detached from push with nobody signed in. Kept on this device only, never
   * in a cookie, which would send it with every request to the site.
   */
  deviceSecret: (namespace: string) => `kirora:device-secret:${namespace}`,
  /**
   * A detachment still being retried, with the device secret it goes with, so a reload
   * carries on with it (within the day from the sign-out).
   */
  pushPendingDetach: (namespace: string) => `kirora:push-pending-detach:${namespace}`,
  /** A logout under way, by its id; with '', what all their keys start with. */
  unfinishedLogout: (namespace: string, id: string) =>
    `${STORAGE_KEY_PREFIX}unfinished-logout:${namespace}:${id}`,
  /** Set while `setPushEnabled(false)` holds: the device's choice, kept past sign-out. */
  pushDisabled: (namespace: string) => `kirora:push-disabled:${namespace}`,
  /** The live sessions, one per user: id, owner and last activity. Shared across subdomains. */
  session: (namespace: string) => `kirora:session:${namespace}`,
  /** `device.id`. Shared across subdomains. */
  installationId: (namespace: string) => `kirora:installation-id:${namespace}`,
  /** The visitor's tracking consent answer. */
  trackingConsent: (namespace: string) => `kirora:tracking-consent:${namespace}`,
  /** A second copy of a refusal, so a value lost or garbled in one key can't lose it. */
  trackingRefused: (namespace: string) => `kirora:tracking-refused:${namespace}`,
  /** In-app reports waiting to be sent, with the user each belongs to. */
  inAppReports: (namespace: string) => `kirora:in-app-reports:${namespace}`,
  /**
   * In `sessionStorage`: the in-app messages this tab holds for its user, with the
   * `stateVersion` that describes them. Kept only together, so a reload sends a version
   * only for messages it still holds.
   */
  inAppState: (namespace: string) => `kirora:in-app-state:${namespace}`,
  /**
   * The same for a website visitor. Apart, as a visitor's session may start on a page that
   * signs its user in a moment later, and theirs must still be there.
   */
  inAppVisitorState: (namespace: string) => `kirora:in-app-visitor-state:${namespace}`,
  /**
   * In this browser session (`sessionStorage`), set when Kirora answers that the
   * workspace has in-app messages turned off: the SDK doesn't connect again until a new
   * session.
   */
  inAppDisabled: (namespace: string) => `kirora:in-app-disabled:${namespace}`,
  /**
   * Site storage (a cookie on the root domain, copied to localStorage): the website
   * visitor's token, written only once the visitor has consented.
   */
  visitorToken: (namespace: string) => `kirora:visitor:${namespace}`,
  /** Site storage: this browser has visited before, for visitor rules. */
  visited: (namespace: string) => `kirora:visited:${namespace}`,
  /** sessionStorage: the workspace's plan has no visitors; not asked again this session. */
  visitorsUnavailable: (namespace: string) => `kirora:visitors-unavailable:${namespace}`,
  /** sessionStorage: display delays counted and events met, for the next page (4.5). */
  inAppTiming: (namespace: string) => `kirora:in-app-timing:${namespace}`,
  /** sessionStorage: banner and inline messages reported displayed this session. */
  inAppDisplayed: (namespace: string) => `kirora:in-app-displayed:${namespace}`,
  /** In-app messages closed, by message id, until they expire: none is shown again. */
  inAppClosed: (namespace: string) => `kirora:in-app-closed:${namespace}`,
  /** In-app messages snoozed, by message id, until their snooze ends. */
  inAppSnoozed: (namespace: string) => `kirora:in-app-snoozed:${namespace}`,
  /** Written and removed straight away, to check `localStorage` works. */
  probe: 'kirora:probe',
} as const;
