import { describe, expect, it, vi } from 'vitest';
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
  const log = vi.fn();
  const inbox = new Inbox({
    api,
    user: () => ({}),
    linkSchemes: [],
    openLink: () => true,
    leave: nothing,
    report: nothing,
    log,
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
  return { inbox, calls, shown, log };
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

  it('keeps the count of a mark of all as read when a message comes before its answer', async () => {
    for (const told of [false, true]) {
      const { inbox, calls, shown } = connected([entry(3), entry(2), entry(1)], 3);
      quietly(inbox.markAllRead());
      inbox.receive({ ...entry(4), unreadCount: 4 });
      expect(inbox.unreadCount).toBe(1);
      const change = { messageIds: ['m1', 'm2', 'm3'], read: true, unreadCount: 1 };
      if (told) {
        inbox.state(change);
      }
      await calls[0]!.answer({ unreadCount: 1 });
      expect(shown()).toEqual([1, 'm4 new', 'm3 read', 'm2 read', 'm1 read']);
      inbox.state(change);
      expect(inbox.unreadCount).toBe(1);
    }
  });

  it('leaves a message unread that comes as Kirora connects, after all were marked read', async () => {
    for (const early of [true, false]) {
      const { inbox, calls, shown } = connected([entry(5), entry(4)], 2);
      inbox.connected({ unreadCount: 2, inboxNextCursor: null, inbox: {} });
      inbox.receive({ ...entry(6), unreadCount: 3 });
      quietly(inbox.markAllRead());
      inbox.receive({ ...entry(7), unreadCount: 4 });
      if (early) {
        await calls[0]!.answer({ unreadCount: 1 });
      }
      [entry(5), entry(4)].forEach((each) => inbox.receive(each));
      inbox.ready();
      if (!early) {
        await calls[0]!.answer({ unreadCount: 1 });
      }
      expect(shown()).toEqual([1, 'm7 new', 'm6 read', 'm5 read', 'm4 read']);
    }
  });

  it('counts a message that came after all were marked read, its deletion refused or not', async () => {
    for (const refused of [true, false]) {
      const { inbox, calls, shown } = connected([entry(5)], 1);
      quietly(inbox.markAllRead());
      inbox.receive({ ...entry(6), unreadCount: 2 });
      quietly(inbox.remove('m6'));
      await calls[0]!.answer({ unreadCount: 1 });
      expect(shown()).toEqual([0, 'm5 read']);
      await (refused ? calls[1]!.refuse() : calls[1]!.answer());
      expect(shown()).toEqual(refused ? [1, 'm6 new', 'm5 read'] : [0, 'm5 read']);
      // Without a count of its own, it adds one to the count held.
      inbox.receive(entry(7));
      expect(inbox.unreadCount).toBe(refused ? 2 : 1);
    }
  });

  it('takes a message off once when it expires before its deletion is answered', async () => {
    for (const refused of [true, false]) {
      const soon = entry(5);
      soon.delivery.expiresAt = new Date(Date.now() + 30).toISOString();
      const { inbox, calls, shown } = connected([soon, entry(4)], 2);
      quietly(inbox.remove('m5'));
      await new Promise((resolve) => setTimeout(resolve, 40));
      inbox.receive({ ...entry(6), unreadCount: 2 });
      expect(inbox.unreadCount).toBe(2);
      await (refused ? calls[0]!.refuse() : calls[0]!.answer());
      expect(shown()).toEqual([2, 'm6 new', 'm4 new']);
    }
  });

  describe.each(['before its entry', 'after ready'])(
    'when Kirora connects again, and the answer comes %s',
    (when) => {
      /** Connects again with `sent`, the call answered before them or after `ready`. */
      async function again(
        { inbox, calls }: ReturnType<typeof connected>,
        sent: ReturnType<typeof entry>[],
        unreadCount: number,
        cursor: string | null = null,
      ) {
        const early = when === 'before its entry';
        inbox.connected({ unreadCount, inboxNextCursor: cursor, inbox: {} });
        if (early) {
          await calls[0]!.answer({ unreadCount: 1 });
        }
        sent.forEach((each) => inbox.receive(each));
        inbox.ready();
        if (!early) {
          await calls[0]!.answer({ unreadCount: 1 });
        }
      }

      it('takes a read off once, whether or not the new count includes it', async () => {
        for (const included of [true, false]) {
          const made = connected([entry(5), entry(4)], 2);
          quietly(made.inbox.markRead('m5', true));
          await again(made, [entry(5, included), entry(4)], included ? 1 : 2);
          expect(made.shown()).toEqual([1, 'm5 read', 'm4 new']);
        }
      });

      it('takes a read off once when its message is too old to be sent again', async () => {
        const made = connected([entry(5), entry(4)], 2);
        quietly(made.inbox.markRead('m4', true));
        await again(made, [entry(5)], 1, 'older');
        expect(made.shown()).toEqual([1, 'm5 new']);
      });

      it('takes a deletion off once, whether or not the new count includes it', async () => {
        for (const included of [true, false]) {
          const made = connected([entry(5), entry(4)], 2);
          quietly(made.inbox.remove('m5'));
          const sent = included ? [entry(4)] : [entry(5), entry(4)];
          await again(made, sent, included ? 1 : 2);
          expect(made.shown()).toEqual([1, 'm4 new']);
        }
      });

      it('keeps all read but a message that came since', async () => {
        for (const included of [true, false]) {
          const made = connected([entry(5), entry(4)], 2);
          quietly(made.inbox.markAllRead());
          const sent = [entry(6), entry(5, included), entry(4, included)];
          await again(made, sent, included ? 1 : 3);
          expect(made.shown()).toEqual([1, 'm6 new', 'm5 read', 'm4 read']);
        }
      });
    },
  );
});

describe('the debug log', () => {
  it('says why a message is left out, live or from an older page, without its words', async () => {
    const { inbox, calls, shown, log } = connected([entry(9)], 1, 'older');
    const changed = (n: number, delivery: object, display: object = {}) => {
      const made = entry(n);
      Object.assign(made.delivery, delivery);
      Object.assign(made.delivery.display, display);
      return made;
    };
    log.mockClear();
    inbox.receive(changed(1, { format: '9.0' }));
    inbox.receive(changed(2, { expiresAt: '2020-01-01T00:00:00Z' }));
    const page = inbox.fetchNextPage();
    await calls[0]!.answer([
      changed(3, {}, { title: 7 }),
      changed(4, {}, { body: 'Secret '.repeat(400) }),
      null,
    ]);
    await page;
    expect(log.mock.calls).toEqual([
      ['debug', 'Inbox message m1 left out: its format is not supported'],
      ['debug', 'Inbox message m2 left out: it has expired'],
      ['debug', 'Inbox message m3 left out: it is not valid'],
      ['debug', 'Inbox message m4 left out: it is too large'],
      ['debug', 'Inbox message with no valid id left out: it is not valid'],
    ]);
    expect(shown()).toEqual([1, 'm9 new']);
  });

  it("says when the workspace's inbox theme can't be read", () => {
    const { inbox, log } = connected([], 0);
    log.mockClear();
    inbox.connected({
      unchanged: true,
      inbox: { settings: {}, theme: { colors: 'red' } },
    });
    expect(log).toHaveBeenCalledWith(
      'debug',
      expect.stringContaining('inbox settings are not valid'),
    );
  });

  it('sends one change at a time, and what waits at once when the page is hidden', async () => {
    const { inbox, calls, shown } = connected([entry(5), entry(4)], 2);
    quietly(inbox.markRead('m5', true));
    quietly(inbox.markRead('m5', true));
    quietly(inbox.markRead('m4', true));
    expect(calls).toHaveLength(1);
    inbox.sendWaiting();
    expect(calls).toHaveLength(3);
    // Answered out of order: a read that Kirora took outlasts an older one's refusal.
    await calls[1]!.answer({ unreadCount: 1 });
    await calls[0]!.refuse();
    await calls[2]!.answer({ unreadCount: 0 });
    expect(shown()).toEqual([0, 'm5 read', 'm4 read']);
    quietly(inbox.markRead('m4', false));
    expect(calls).toHaveLength(4);
  });

  it('brings a message back unread when its deletion is refused before its read', async () => {
    const { inbox, calls, shown } = connected([entry(5)], 1);
    quietly(inbox.markRead('m5', true));
    quietly(inbox.remove('m5'));
    inbox.sendWaiting();
    await calls[1]!.refuse();
    await calls[0]!.refuse();
    expect(shown()).toEqual([1, 'm5 new']);
  });

  it('drops the changes still waiting when logout() runs out of time', async () => {
    const { inbox, calls } = connected([entry(5)], 1);
    quietly(inbox.markRead('m5', true));
    const waiting = inbox.markRead('m5', false);
    const dropped = expect(waiting).rejects.toThrow('signed out');
    await inbox.finish(Date.now() + 20);
    await dropped;
    await calls[0]!.answer();
    expect(calls).toHaveLength(1);
  });
});
