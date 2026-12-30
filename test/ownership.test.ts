import { afterEach, expect, it, vi } from 'vitest';
import { Kirora, type KiroraOptions } from '../src/index.js';
import {
  savedLogouts,
  accepted,
  fakeKirora,
  tokenFor,
  sentEvents,
  userOf,
} from './fake-kirora.js';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

type SentEvent = { name: string; context: { sessionId?: string } };

function client(options: Partial<KiroraOptions> = {}) {
  return new Kirora({ clientKey: 'kirora_pk_a', logLevel: 'none', ...options });
}

it('makes events from before sign-in the first user’s, never the next one’s', async () => {
  // Ada's sends fail, as if offline; Bob's go.
  const sent: [string | undefined, string][] = [];
  vi.stubGlobal('fetch', (_url: string, init: RequestInit) => {
    const user = userOf(init);
    if (user === 'ada') {
      return Promise.resolve(new Response(null, { status: 503 }));
    }
    const batch = JSON.parse(String(init.body)) as { events: SentEvent[] };
    sent.push(
      ...batch.events.map((event): [string | undefined, string] => [user, event.name]),
    );
    return Promise.resolve(accepted(batch));
  });
  const kirora = client({ trackSessions: false });
  kirora.track('Pricing Viewed');

  await kirora.identify(tokenFor('ada'));
  await kirora.flush();
  // Bob replaces Ada without a logout.
  await kirora.identify(tokenFor('bob'));
  kirora.track('Invoice Paid');
  await kirora.flush();
  expect(sent).toEqual([['bob', 'Invoice Paid']]);
  kirora.destroy();
});

it('gives events tracked while a token is fetched to whoever it signs in, not the user before', async () => {
  const server = fakeKirora();
  const fetches: { resolve: (token: string) => void; reject: (e: Error) => void }[] = [];
  const kirora = client({
    trackSessions: false,
    fetchUserToken: () =>
      new Promise((resolve, reject) => fetches.push({ resolve, reject })),
  });
  await kirora.identify(tokenFor('ada'));
  kirora.track('Before');

  // It fails: Ada stays signed in, but what was tracked meanwhile may not be hers.
  const failing = kirora.identify();
  kirora.track('While Failing');
  fetches[0]!.reject(new Error('offline'));
  await expect(failing).rejects.toThrow();
  kirora.track('After Failing');
  await kirora.flush();

  // Those replaced by a later call finish quietly, whether or not their token comes.
  const replaced = [kirora.identify(), kirora.identify()];
  const latest = kirora.identify();
  kirora.track('While Fetching');
  fetches[1]!.resolve(tokenFor('cat'));
  fetches[2]!.reject(new Error('offline'));
  fetches[3]!.resolve(tokenFor('bob'));
  await Promise.all([...replaced, latest]);
  // A token passed in needs no waiting.
  void kirora.identify(tokenFor('dan'));
  kirora.track('With A Token');
  await kirora.flush();
  await kirora.identify(tokenFor('bob'));
  await kirora.flush();

  const events = sentEvents(server.handled).map(({ user, name }) => `${user}: ${name}`);
  expect(events.sort()).toEqual([
    'ada: After Failing',
    'ada: Before',
    'bob: While Failing',
    'bob: While Fetching',
    'dan: With A Token',
  ]);
  kirora.destroy();
});

it('lets only one of two tabs signing in as different users take an event', async () => {
  const server = fakeKirora();
  const signedOut = client({ trackSessions: false });
  signedOut.track('Pricing Viewed');
  await vi.waitFor(() =>
    expect(
      localStorage.getItem('kirora:events:kirora_pk_a@api.kirora.io'),
    ).not.toBeNull(),
  );
  signedOut.destroy();

  const adaTab = client({ trackSessions: false });
  const bobTab = client({ trackSessions: false });
  await Promise.all([adaTab.identify(tokenFor('ada')), bobTab.identify(tokenFor('bob'))]);
  await Promise.all([adaTab.flush(), bobTab.flush()]);

  expect(sentEvents(server.handled).map(({ name }) => name)).toEqual(['Pricing Viewed']);
});

it('adopts nothing for a sign-in whose token never arrives', async () => {
  const server = fakeKirora();
  const kirora = client({
    trackSessions: false,
    fetchUserToken: () => Promise.reject(new Error('offline')),
  });
  kirora.track('Pricing Viewed');
  await expect(kirora.identify()).rejects.toThrow();
  await kirora.identify(tokenFor('bob'));
  await kirora.flush();
  expect(sentEvents(server.handled).map(({ user }) => user)).toEqual(['bob']);
});

it('starts a new visit when the user changes, and after logout', async () => {
  const server = fakeKirora();
  const kirora = client();
  await kirora.identify(tokenFor('ada'));
  kirora.track('Pricing Viewed');
  await kirora.flush();
  await kirora.identify(tokenFor('bob'));
  kirora.track('Plan Compared');
  await kirora.flush();
  await kirora.logout();
  await kirora.identify(tokenFor('bob'));
  kirora.track('Invoice Paid');
  await kirora.flush();

  const sent = sentEvents(server.handled);
  expect(sent.map(({ user, name }) => [user, name])).toEqual([
    ['ada', 'Session Started'],
    ['ada', 'Pricing Viewed'],
    ['bob', 'Session Started'],
    ['bob', 'Plan Compared'],
    ['bob', 'Session Started'],
    ['bob', 'Invoice Paid'],
  ]);
  expect(new Set(sent.map(({ sessionId }) => sessionId)).size).toBe(3);
});

it('continues a visit from before sign-in, and across a reload, for its owner', async () => {
  const server = fakeKirora();
  const first = client();
  first.track('Pricing Viewed');
  await first.identify(tokenFor('ada'));
  await first.flush();
  first.destroy();

  // The reload: the page loads before identify() is called again.
  const reloaded = client();
  await reloaded.identify(tokenFor('ada'));
  reloaded.track('Invoice Paid');
  await reloaded.flush();

  const sent = sentEvents(server.handled);
  expect(sent.map(({ name }) => name)).toEqual([
    'Session Started',
    'Pricing Viewed',
    'Invoice Paid',
  ]);
  expect(new Set(sent.map(({ sessionId }) => sessionId)).size).toBe(1);
});

it('keeps each workspace’s visit, device id and consent apart', () => {
  const a = client({ trackSessions: true });
  const b = client({ clientKey: 'kirora_pk_b', trackSessions: true });
  b.setTrackingConsent(false);
  a.track('Pricing Viewed');

  expect(localStorage.getItem('kirora:tracking-consent:kirora_pk_b@api.kirora.io')).toBe(
    'refused',
  );
  expect(localStorage.getItem('kirora:tracking-consent:kirora_pk_a@api.kirora.io')).toBe(
    null,
  );
  expect(localStorage.getItem('kirora:session:kirora_pk_a@api.kirora.io')).not.toBeNull();
  expect(localStorage.getItem('kirora:session:kirora_pk_b@api.kirora.io')).toBeNull();
  a.destroy();
  b.destroy();
});

it('gives back the events a sign-in adopted when Kirora refuses its token', async () => {
  const sent: [string | undefined, string][] = [];
  vi.stubGlobal('fetch', (_url: string, init: RequestInit) => {
    const user = userOf(init);
    if (user === 'mallory') {
      return Promise.resolve(new Response(null, { status: 401 }));
    }
    const batch = JSON.parse(String(init.body)) as { events: SentEvent[] };
    sent.push(
      ...batch.events.map((event): [string | undefined, string] => [user, event.name]),
    );
    return Promise.resolve(accepted(batch));
  });
  const kirora = client({ trackSessions: false });
  kirora.track('Pricing Viewed');
  await kirora.identify(tokenFor('mallory'));
  await kirora.flush();
  await vi.waitFor(() =>
    expect(localStorage.getItem('kirora:events:kirora_pk_a@api.kirora.io')).toContain(
      '"owner":null',
    ),
  );
  await kirora.identify(tokenFor('bob'));
  await kirora.flush();
  expect(sent).toEqual([['bob', 'Pricing Viewed']]);
  kirora.destroy();
});

it('keeps the user id out of the session cookie', () => {
  const cookies: string[] = [];
  vi.stubGlobal('location', new URL('https://example.com/'));
  vi.stubGlobal('document', {
    title: '',
    referrer: '',
    visibilityState: 'visible',
    querySelector: () => null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    get cookie() {
      return '';
    },
    set cookie(value: string) {
      cookies.push(value);
    },
  });
  vi.stubGlobal('addEventListener', () => undefined);
  vi.stubGlobal('removeEventListener', () => undefined);
  fakeKirora();
  const kirora = client();
  return kirora.identify(tokenFor('ada@example.com')).then(() => {
    kirora.track('Pricing Viewed');
    expect(cookies.some((cookie) => cookie.startsWith('kirora_session_'))).toBe(true);
    expect(cookies.join('\n')).not.toContain('ada');
    kirora.destroy();
  });
});

it('gives back adopted events after a 502, as a gateway never checked the token', async () => {
  const sent: [string | undefined, string][] = [];
  let gatewayDown = true;
  vi.stubGlobal('fetch', (_url: string, init: RequestInit) => {
    const user = userOf(init);
    if (user === 'mallory') {
      if (gatewayDown) {
        gatewayDown = false;
        return Promise.resolve(new Response(null, { status: 502 }));
      }
      return Promise.resolve(new Response(null, { status: 401 }));
    }
    const batch = JSON.parse(String(init.body)) as { events: SentEvent[] };
    sent.push(
      ...batch.events.map((event): [string | undefined, string] => [user, event.name]),
    );
    return Promise.resolve(accepted(batch));
  });
  const kirora = client({ trackSessions: false });
  kirora.track('Pricing Viewed');
  await kirora.identify(tokenFor('mallory'));
  await kirora.flush();
  await kirora.flush();
  await vi.waitFor(() =>
    expect(localStorage.getItem('kirora:events:kirora_pk_a@api.kirora.io')).toContain(
      '"owner":null',
    ),
  );
  await kirora.identify(tokenFor('bob'));
  await kirora.flush();
  expect(sent).toEqual([['bob', 'Pricing Viewed']]);
  kirora.destroy();
});

it('never signs out a user who signs in just after logout() is called', async () => {
  const server = fakeKirora();
  const kirora = client({ trackSessions: false });
  await kirora.identify(tokenFor('ada'));
  kirora.track('Pricing Viewed');
  const loggedOut = kirora.logout();
  const bob = kirora.identify(tokenFor('bob'));
  await Promise.all([loggedOut, bob]);

  await kirora.setPushConsent(true);
  expect(server.requests.at(-1)).toMatchObject({ path: '/push-consent', user: 'bob' });
  // Ada's event is dropped with her logout, never sent as Bob.
  kirora.track('Invoice Paid');
  await kirora.flush();
  expect(sentEvents(server.handled).map(({ user, name }) => [user, name])).toEqual([
    ['bob', 'Invoice Paid'],
  ]);
  kirora.destroy();
});

it("doesn't hold back the next user's events for a signed-out user's failed send", async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const sent: [string | undefined, string][] = [];
  let failAdasSend: (() => void) | undefined;
  vi.stubGlobal('fetch', (_url: string, init: RequestInit) => {
    const user = userOf(init);
    const batch = JSON.parse(String(init.body)) as { events: SentEvent[] };
    if (user === 'ada') {
      // Ada's send hangs, then fails with a long Retry-After once Bob is signed in.
      return new Promise<Response>((resolve) => {
        failAdasSend = () =>
          resolve(new Response(null, { status: 503, headers: { 'retry-after': '600' } }));
      });
    }
    sent.push(
      ...batch.events.map((event): [string | undefined, string] => [user, event.name]),
    );
    return Promise.resolve(accepted(batch));
  });
  const kirora = client({ trackSessions: false });
  await kirora.identify(tokenFor('ada'));
  kirora.track('Invoice Paid');
  void kirora.flush();
  // Her logout gives up waiting after 5 seconds.
  const loggedOut = kirora.logout();
  await vi.advanceTimersByTimeAsync(5_000);
  await loggedOut;

  await kirora.identify(tokenFor('bob'));
  kirora.track('Plan Upgraded');
  failAdasSend!();
  await vi.advanceTimersByTimeAsync(31_000);
  expect(sent).toEqual([['bob', 'Plan Upgraded']]);
  kirora.destroy();
});

it.each<[string, (kirora: Kirora) => unknown, [string | undefined, string][]]>([
  ['calls logout()', (kirora) => kirora.logout(), []],
  [
    'signs someone in',
    (kirora) => kirora.identify(tokenFor('bob')),
    [['bob', 'Being Filtered']],
  ],
  [
    'signs someone in on a new client',
    (kirora) => {
      kirora.destroy();
      return client({ trackSessions: false }).identify(tokenFor('bob'));
    },
    [['bob', 'Being Filtered']],
  ],
])(
  'keeps an event from the user after next when its beforeSend %s',
  async (_, act, expected) => {
    const server = fakeKirora();
    // As a page load finds it: Ada's session goes on, but she isn't signed in yet.
    const earlier = client({ trackSessions: true });
    await earlier.identify(tokenFor('ada'));
    earlier.track('Before');
    await earlier.flush();
    earlier.destroy();

    let acted: unknown;
    const kirora: Kirora = client({
      trackSessions: true,
      beforeSend: (event) => {
        if (event.name === 'Being Filtered') {
          acted = act(kirora);
        }
        return event;
      },
    });
    kirora.track('Being Filtered');
    await acted;

    const later = client({ trackSessions: false });
    await later.identify(tokenFor('carol'));
    await later.flush();
    expect(
      sentEvents(server.handled)
        .filter(({ name }) => name === 'Being Filtered')
        .map(({ user, name }) => [user, name]),
    ).toEqual(expected);
    kirora.destroy();
    later.destroy();
  },
);

it('forgets the event whose beforeSend withdraws consent', async () => {
  const stored = vi.spyOn(localStorage, 'setItem');
  const kirora: Kirora = client({
    trackSessions: false,
    beforeSend: (event) => {
      if (event.name === 'Being Filtered') {
        // Not stored even for a moment, nor if they change their mind.
        kirora.setTrackingConsent(false);
        kirora.setTrackingConsent(true);
      }
      return event;
    },
  });
  kirora.track('Being Filtered');
  kirora.track('Allowed Again');
  await vi.waitFor(() =>
    expect(JSON.stringify(stored.mock.calls)).toContain('Allowed Again'),
  );
  expect(JSON.stringify(stored.mock.calls)).not.toContain('Being Filtered');
  kirora.destroy();
});

/** A client whose `fetchUserToken` answers when `signInAs` is called. */
function clientAwaitingToken() {
  let answer!: (token: string) => void;
  const kirora = client({
    trackSessions: false,
    fetchUserToken: () => new Promise((resolve) => (answer = resolve)),
  });
  return { kirora, signInAs: (user: string) => answer(tokenFor(user)) };
}

const EVENTS_KEY = 'kirora:events:kirora_pk_a@api.kirora.io';
const storedEvents = () => localStorage.getItem(EVENTS_KEY) ?? '';

it('finishes a logout another tab closed on before a tab already open signs someone in', async () => {
  const server = fakeKirora();
  const open = client({ trackSessions: false });
  const { kirora: closed } = clientAwaitingToken();
  await closed.identify(tokenFor('ada'));
  void closed.identify();
  closed.track('While Fetching');
  void closed.logout();
  closed.destroy();
  await vi.waitFor(() => expect(storedEvents()).toContain('While Fetching'));

  await open.identify(tokenFor('bob'));
  await open.flush();
  expect(sentEvents(server.handled)).toEqual([]);
  expect(storedEvents()).not.toContain('While Fetching');
  open.destroy();
});

it('still finishes a logout whose page closed after another tab was done with its own', async () => {
  const server = fakeKirora();
  const other = client({ trackSessions: false });
  await other.identify(tokenFor('ada'));
  const { kirora: closed } = clientAwaitingToken();
  await closed.identify(tokenFor('bob'));
  void closed.identify();
  const loggedOut = other.logout();
  closed.track('While Fetching');
  void closed.logout();
  await loggedOut;
  closed.destroy();

  const next = client({ trackSessions: false });
  await next.identify(tokenFor('cat'));
  await next.flush();
  expect(sentEvents(server.handled)).toEqual([]);
  other.destroy();
  next.destroy();
});

it('keeps both records when two tabs log out at the same moment', async () => {
  fakeKirora();
  const ada = client({ trackSessions: false });
  await ada.identify(tokenFor('ada'));
  const bob = client({ trackSessions: false });
  await bob.identify(tokenFor('bob'));
  // A workspace whose address differs only by a port, whose logout isn't theirs to finish.
  localStorage.setItem(
    'kirora:unfinished-logout:kirora_pk_a@api.kirora.io:8443:x',
    JSON.stringify({ subject: 'other', at: 1 }),
  );

  // Bob's is saved just as Ada's tab is writing hers.
  const write = localStorage.setItem.bind(localStorage);
  vi.spyOn(localStorage, 'setItem').mockImplementationOnce((key, value) => {
    void bob.logout();
    write(key, value);
  });
  const adaLoggedOut = ada.logout();
  bob.destroy();
  await adaLoggedOut;
  expect(savedLogouts().map(({ subject }) => subject)).toEqual(['other', 'bob']);

  const next = client({ trackSessions: false });
  await next.identify(tokenFor('cat'));
  await vi.waitFor(() =>
    expect(savedLogouts().map(({ subject }) => subject)).toEqual(['other']),
  );
  ada.destroy();
  next.destroy();
});

it('finishes a logout for the user a sign-in under way when it was called signed in', async () => {
  fakeKirora(({ path }) => path === '/events/batch');
  const { kirora: closed, signInAs } = clientAwaitingToken();
  await closed.identify(tokenFor('ada'));
  void closed.identify();
  closed.track('While Fetching');
  void closed.logout();
  signInAs('bob');
  await vi.waitFor(() => expect(storedEvents()).toContain('"owner":"bob"'));
  closed.destroy();

  const next = client({ trackSessions: false });
  await next.identify(tokenFor('cat'));
  expect(storedEvents()).not.toContain('While Fetching');
  next.destroy();
});

it('keeps what was tracked after logout() from the user a sign-in under way signs in', async () => {
  const server = fakeKirora();
  const { kirora, signInAs } = clientAwaitingToken();
  await kirora.identify(tokenFor('ada'));
  void kirora.identify();
  const loggedOut = kirora.logout();
  kirora.track('After Logout');
  signInAs('bob');
  await loggedOut;
  await kirora.identify(tokenFor('cat'));
  await kirora.flush();
  expect(sentEvents(server.handled).map(({ user, name }) => [user, name])).toEqual([
    ['cat', 'After Logout'],
  ]);
  kirora.destroy();
});

it('keeps what is tracked right after logout() for the next user', async () => {
  const server = fakeKirora();
  const kirora = client({ trackSessions: false });
  await kirora.identify(tokenFor('ada'));
  const loggedOut = kirora.logout();
  kirora.track('After Logout');
  await loggedOut;
  await kirora.identify(tokenFor('bob'));
  await kirora.flush();
  expect(sentEvents(server.handled).map(({ user }) => user)).toEqual(['bob']);
  kirora.destroy();
});
