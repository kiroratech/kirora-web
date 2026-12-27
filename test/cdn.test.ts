import { afterEach, expect, it, vi } from 'vitest';
import type { Kirora, KiroraOptions } from '../src/index.js';
import { fakeKirora, tokenFor, type SentRequest } from './fake-kirora.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

type Call = [
  method: string,
  args: unknown[],
  held: { at: number; href: string; title: string },
];

/** What the loader snippet (docs/script-tag.md) leaves on `window.kirora`, with these calls queued. */
function loaderSnippet(options: KiroraOptions, calls: [string, ...unknown[]][]) {
  const held = () => ({ at: Date.now(), href: 'https://example.com/', title: 'Home' });
  const queue =
    (method: string) =>
    (...args: unknown[]) =>
      void snippet.push([method, args, held()]);
  const snippet = Object.assign([] as Call[], {
    options,
    start: held(),
    identify: queue('identify'),
    logout: queue('logout'),
    track: queue('track'),
  });
  for (const [method, ...args] of calls) {
    snippet.push([method, args, held()]);
  }
  return snippet;
}

/** Loads the script-tag build over `snippet`, as the CDN script would. */
async function loadCdn(snippet: unknown) {
  vi.resetModules();
  vi.stubGlobal('window', globalThis);
  vi.stubGlobal('kirora', snippet);
  await import('../src/cdn.js');
}

/** The SDK, once the backlog has been replayed and `window.kirora` is the SDK. */
async function replayed(): Promise<Kirora> {
  const current = () => (globalThis as unknown as { kirora: unknown }).kirora;
  await vi.waitFor(() => expect(Array.isArray(current())).toBe(false));
  return current() as Kirora;
}

const batches = (requests: SentRequest[]) =>
  requests
    .filter((request) => request.path === '/events/batch')
    .map((request) => [
      request.user,
      (request.body as { events: { name: string }[] }).events.map((event) => event.name),
    ]);

it('replays each queued call once the one before it has finished', async () => {
  const server = fakeKirora();
  let answerAlice: (token: string) => void = () => undefined;
  const snippet = loaderSnippet(
    {
      clientKey: 'kirora_pk_a',
      trackSessions: false,
      fetchUserToken: () => new Promise((resolve) => (answerAlice = resolve)),
    },
    [['identify'], ['track', 'Alice Event'], ['identify', tokenFor('bob')]],
  );

  await loadCdn(snippet);
  // Made by the page while the backlog replays: it waits its turn.
  snippet.track('Bob Event');
  answerAlice(tokenFor('alice'));
  const kirora = await replayed();
  await kirora.flush();
  await kirora.identify(tokenFor('alice'));
  await kirora.flush();

  expect(batches(server.requests)).toEqual([
    ['bob', ['Bob Event']],
    ['alice', ['Alice Event']],
  ]);
});

it('replays a logout before the calls after it, and carries on past a failed call', async () => {
  const server = fakeKirora();
  const failed = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const snippet = loaderSnippet(
    {
      clientKey: 'kirora_pk_a',
      trackSessions: false,
      fetchUserToken: () => Promise.reject(new Error('signed out')),
    },
    [
      ['identify', tokenFor('alice')],
      ['track', 'Invoice Paid'],
      ['logout'],
      ['track', 'Pricing Viewed'],
      ['identify'],
      ['identify', tokenFor('bob')],
    ],
  );

  await loadCdn(snippet);
  const kirora = await replayed();
  await kirora.flush();

  expect(batches(server.requests)).toEqual([
    ['alice', ['Invoice Paid']],
    ['bob', ['Pricing Viewed']],
  ]);
  expect(failed).toHaveBeenCalledWith('Kirora: identify failed', expect.anything());
  failed.mockRestore();
});

it("doesn't log a queued call that failed when logLevel is 'none'", async () => {
  fakeKirora();
  const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const snippet = loaderSnippet(
    {
      clientKey: 'kirora_pk_a',
      logLevel: 'none',
      fetchUserToken: () => Promise.reject(new Error('signed out')),
    },
    [['identify']],
  );
  await loadCdn(snippet);
  const kirora = await replayed();
  expect(logged).not.toHaveBeenCalled();
  logged.mockRestore();
  kirora.destroy();
});

it('still takes calls made through the snippet once the backlog has replayed', async () => {
  const server = fakeKirora();
  const snippet = loaderSnippet({ clientKey: 'kirora_pk_a', trackSessions: false }, [
    ['identify', tokenFor('alice')],
  ]);

  await loadCdn(snippet);
  const kirora = await replayed();
  // Through a reference to the snippet the page kept from before the script loaded.
  snippet.track('Late Event');
  await kirora.flush();
  snippet.identify(tokenFor('bob'));
  snippet.track('Bob Event');
  await kirora.flush();

  expect(batches(server.requests)).toEqual([
    ['alice', ['Late Event']],
    ['bob', ['Bob Event']],
  ]);
});

it('adds a click listener queued before the SDK loaded', async () => {
  fakeKirora();
  const listener = () => undefined;
  const snippet = loaderSnippet({ clientKey: 'kirora_pk_a', logLevel: 'none' }, [
    ['addNotificationClickListener', listener],
  ]);
  await loadCdn(snippet);
  const kirora = await replayed();
  const { listeners } = (kirora as unknown as { taps: { listeners: Set<unknown> } }).taps;
  expect(listeners.has(listener)).toBe(true);
  kirora.destroy();
});

it('goes on past a queued showMessage(), which waits until a user signs in', async () => {
  const server = fakeKirora();
  const snippet = loaderSnippet({ clientKey: 'kirora_pk_a', trackSessions: false }, [
    ['showMessage', 'welcome'],
    ['identify', tokenFor('alice')],
    ['track', 'Alice Event'],
  ]);

  vi.resetModules();
  // As in a browser before anyone signs in: it settles only once a message shows.
  const { Kirora: Sdk } = await import('../src/kirora.js');
  vi.spyOn(Sdk.prototype, 'showMessage').mockReturnValue(new Promise(() => undefined));
  vi.stubGlobal('window', globalThis);
  vi.stubGlobal('kirora', snippet);
  await import('../src/cdn.js');
  const kirora = await replayed();
  await kirora.flush();

  expect(batches(server.requests)).toEqual([['alice', ['Alice Event']]]);
  kirora.destroy();
});

it('sets the colours at once, though an identify() queued before is still under way', async () => {
  fakeKirora();
  const snippet = loaderSnippet(
    {
      clientKey: 'kirora_pk_a',
      logLevel: 'none',
      fetchUserToken: () => new Promise(() => undefined),
    },
    [['identify'], ['setColorScheme', 'dark'], ['setInboxTheme', { shadow: 'none' }]],
  );
  vi.resetModules();
  const { Kirora: Sdk } = await import('../src/kirora.js');
  const scheme = vi.spyOn(Sdk.prototype, 'setColorScheme');
  const theme = vi.spyOn(Sdk.prototype, 'setInboxTheme');
  vi.stubGlobal('window', globalThis);
  vi.stubGlobal('kirora', snippet);
  await import('../src/cdn.js');
  expect(scheme).toHaveBeenCalledWith('dark');
  expect(theme).toHaveBeenCalledWith({ shadow: 'none' });
});

it('pauses messages at once, though an identify() queued before is still under way', async () => {
  fakeKirora();
  const snippet = loaderSnippet(
    {
      clientKey: 'kirora_pk_a',
      logLevel: 'none',
      // The site's server is slow to answer.
      fetchUserToken: () => new Promise(() => undefined),
    },
    [['identify'], ['pauseInApp']],
  );
  vi.resetModules();
  const { Kirora: Sdk } = await import('../src/kirora.js');
  const pause = vi.spyOn(Sdk.prototype, 'pauseInApp');
  vi.stubGlobal('window', globalThis);
  vi.stubGlobal('kirora', snippet);
  await import('../src/cdn.js');
  expect(pause).toHaveBeenCalledTimes(1);
  // And one the page makes while the queue is still being replayed.
  snippet.push(['pauseInApp', [], { at: Date.now(), href: '', title: '' }]);
  expect(pause).toHaveBeenCalledTimes(2);
});
