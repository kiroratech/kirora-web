/** showMessage() waits this long for a stream to show on, then gives up quietly. */
export const STREAM_WAIT_MS = 10_000;

/**
 * A campaign asked for before it could be shown, for `subject` (anyone signed in or
 * visiting, when undefined), and how its caller hears the end.
 */
export type WantedMessage = {
  campaignId: string;
  subject: string | undefined;
  until: number;
  settle: (shown: Promise<void>) => void;
};

/**
 * Waits in `list` until `settle` is called, then settles as that does; resolves, asking
 * nothing, if that hasn't happened within `STREAM_WAIT_MS`.
 */
export function waitForMessage(
  list: WantedMessage[],
  campaignId: string,
  subject?: string,
  until = Date.now() + STREAM_WAIT_MS,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const at = list.indexOf(entry);
      if (at >= 0) {
        list.splice(at, 1);
      }
      resolve();
    }, until - Date.now());
    const entry: WantedMessage = {
      campaignId,
      subject,
      until,
      settle: (shown) => {
        clearTimeout(timer);
        void shown.then(resolve, reject);
      },
    };
    list.push(entry);
  });
}

/** Shows everything waiting in `list` on `inApp`, now that it's there. */
export function showWaiting(
  list: WantedMessage[],
  inApp: {
    showMessage: (campaignId: string, subject?: string, until?: number) => Promise<void>;
  },
): void {
  list
    .splice(0)
    .forEach(({ campaignId, subject, until, settle }) =>
      settle(inApp.showMessage(campaignId, subject, until)),
    );
}

/** Settles everything waiting in `list` with nothing shown: Kirora is stopping. */
export function dropWaiting(list: WantedMessage[]): void {
  list.splice(0).forEach(({ settle }) => settle(Promise.resolve()));
}
