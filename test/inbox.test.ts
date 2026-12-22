import { describe, expect, it } from 'vitest';
import { Inbox } from '../src/in-app/inbox.js';

/** An entry as Kirora sends it, `m1` being older than `m2`. */
const entry = (n: number, read = false) => ({
  delivery: {
    format: '1.0',
    messageId: `m${n}`,
    dispatchId: `d${n}`,
    revision: 1,
    priority: 0,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    language: 'en',
    direction: 'ltr',
    display: {
      mode: 'inbox',
      title: `Message ${n}`,
      sentAt: new Date(1.7e12 + n * 1000).toISOString(),
    },
  },
  read,
  deletable: true,
});

type Call = {
  answer: (value?: unknown) => Promise<void>;
  refuse: () => Promise<void>;
};

/** An inbox connected with `entries`, and its calls to Kirora, answered by the test. */
function connected(
  entries: ReturnType<typeof entry>[],
  unreadCount: number,
  cursor: string | null = null,
) {
  const calls: Call[] = [];
  const settled = () => new Promise<void>((resolve) => setTimeout(resolve));
  const api = {
    request: (_method: string, _path: string, options: { onMeta?(meta: object): void }) =>
      new Promise((resolve, reject) =>
        calls.push({
          answer: (value) => {
            options.onMeta?.({ pagination: { nextCursor: null } });
            resolve(value);
            return settled();
          },
          refuse: () => {
            reject(new Error('refused'));
            return settled();
          },
        }),
      ),
  };
  const nothing = () => undefined;
  const inbox = new Inbox({
    api,
    user: () => ({}),
    linkSchemes: [],
    openLink: () => true,
    leave: nothing,
    report: nothing,
    log: nothing,
    changed: nothing,
    now: () => Date.now(),
    retry: () => false,
  } as unknown as ConstructorParameters<typeof Inbox>[0]);
  inbox.connected({ unchanged: false, unreadCount, inboxNextCursor: cursor, inbox: {} });
  entries.forEach((each) => inbox.receive(each));
  inbox.ready();
  const shown = () => [
    inbox.unreadCount,
    ...inbox.list().map(({ messageId, read }) => `${messageId} ${read ? 'read' : 'new'}`),
  ];
  return { inbox, calls, shown };
}

const quietly = (call: Promise<void>) => void call.catch(() => undefined);

describe('the inbox, with changes still unanswered', () => {
  it('undoes a refused read-all for a page that came during it, changed again since', async () => {
    const { inbox, calls, shown } = connected([entry(5)], 2, 'cursor');
    quietly(inbox.fetchNextPage());
    quietly(inbox.markAllRead());
    await calls[0]!.answer([entry(1)]);
    expect(shown()).toEqual([0, 'm5 read', 'm1 read']);
    quietly(inbox.markRead('m1', true));
    await calls[1]!.refuse();
    await calls[2]!.refuse();
    expect(shown()).toEqual([2, 'm5 new', 'm1 new']);
  });

  it('counts a message deleted twice once', async () => {
    const { inbox, calls, shown } = connected([entry(5), entry(4), entry(3)], 3);
    quietly(inbox.remove('m5'));
    quietly(inbox.remove('m5'));
    await calls[0]!.refuse();
    inbox.state({ messageIds: ['m5'], deleted: true, unreadCount: 2 });
    await calls[1]!.answer();
    expect(shown()).toEqual([2, 'm4 new', 'm3 new']);
  });

  it("counts a read once when another tab's inbox already holds it", async () => {
    const { inbox, calls, shown } = connected([entry(5), entry(4)], 2);
    const other = connected([entry(5, true), entry(4)], 1).inbox;
    quietly(inbox.markRead('m5', true));
    inbox.restore(structuredClone(other.snapshot()!));
    await calls[0]!.answer({ unreadCount: 1 });
    expect(shown()).toEqual([1, 'm5 read', 'm4 new']);
  });

  it("keeps a message deleted when another tab's inbox no longer holds it", async () => {
    for (const refused of [false, true]) {
      const { inbox, calls, shown } = connected([entry(5), entry(4)], 2);
      const other = connected([entry(4)], 1).inbox;
      quietly(inbox.remove('m5'));
      inbox.restore(structuredClone(other.snapshot()!));
      await (refused ? calls[0]!.refuse() : calls[0]!.answer());
      expect(shown()).toEqual([1, 'm4 new']);
    }
  });
});
