import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { InboxListener, Kirora as KiroraClient } from '../src/index.js';
import {
  checkDelivery,
  checkInboxSettings,
  conditionHolds,
  htmlAction,
  matchesPage,
  questionsIn,
  type Action,
  type Component,
  type Delivery,
  type Question,
} from '../src/in-app/delivery.js';
import { cleanInApp } from '../src/in-app/cleanup.js';
import { checkInboxTheme } from '../src/in-app/inbox-theme.js';
import { sentOn, sentWhen } from '../src/in-app/sent-when.js';
import { Timing } from '../src/in-app/timing.js';
import { withParameters } from '../src/in-app/links.js';
import { outcomeOf, phoneNumber, problemOf } from '../src/in-app/questions.js';
import type { RenderHandlers } from '../src/in-app/renderer.js';
import { readEvents, type StreamEvent } from '../src/in-app/sse.js';
import { accepted, fakeLocks, tokenFor } from './fake-kirora.js';

/** What the mocked renderer drew, and how to act on it as the customer would. */
const screen = {
  drawn: [] as {
    messageId: string;
    /** The delivery as checked, to switch tabs as a customer would. */
    delivery: Delivery;
    handlers: RenderHandlers;
    removed: boolean;
    /** Steps drawn after the first, in turn. */
    steps: string[];
    /** The questions shown as blocking, each time. */
    problems: string[][];
  }[],
  /** Drawing throws while true, as on a page that breaks it. */
  failing: false,
};

vi.doMock('../src/in-app/renderer.js', () => ({
  drawMessage: (delivery: Delivery, handlers: RenderHandlers) => {
    if (screen.failing) {
      throw new Error('drawing broke');
    }
    const drawn = {
      messageId: delivery.messageId,
      delivery,
      handlers,
      removed: false,
      steps: [] as string[],
      problems: [] as string[][],
    };
    screen.drawn.push(drawn);
    return {
      showStep: (stepId: string) => drawn.steps.push(stepId),
      showProblems: (problems: { key: string }[]) =>
        drawn.problems.push(problems.map(({ key }) => key)),
      remove: () => {
        drawn.removed = true;
      },
    };
  },
}));

// Imported again once the renderer is replaced (the setup loaded it first): these tests
// have no DOM.
vi.resetModules();
const { Kirora, KiroraError, SDK_VERSION } = await import('../src/index.js');
const { EventDelivery } = await import('../src/events/event-delivery.js');

/** Clients made by `signedIn`, destroyed after each test so none outlives its page. */
const clients: KiroraClient[] = [];

afterEach(() => {
  clients.splice(0).forEach((client) => client.destroy());
  screen.drawn.length = 0;
  vi.unstubAllGlobals();
});

/** Example A.1 of the Message Format Specification, with Kirora's renamed ids. */
function signInModal(overrides: Record<string, unknown> = {}) {
  return {
    format: '1.0',
    messageId: 'msg_signin',
    dispatchId: 'dsp_signin',
    revision: 1,
    priority: 0,
    expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
    language: 'en',
    direction: 'ltr',
    display: { mode: 'modal' },
    theme: {
      colors: {
        background: { light: '#FFFFFF', dark: '#1B1D21' },
        text: { light: '#16181D', dark: '#F3F4F6' },
        accent: { light: '#1F4FD8', dark: '#8FB0FF' },
        buttonText: { light: '#FFFFFF', dark: '#0B1633' },
      },
    },
    steps: [
      {
        id: 'main',
        root: {
          type: 'column',
          gap: 12,
          children: [
            { type: 'text', variant: 'title', text: 'New sign-in to your account' },
            {
              type: 'button',
              id: 'secure',
              text: 'Secure my account',
              actions: [
                { type: 'openUrl', url: 'https://shop.example/security' },
                { type: 'dismiss' },
              ],
            },
            {
              type: 'button',
              id: 'mine',
              text: 'It was me',
              variant: 'link',
              actions: [{ type: 'dismiss' }],
            },
          ],
        },
      },
    ],
    ...overrides,
  };
}

/** A message of two steps: `next` goes on, or to `last` while `q` is answered. */
function twoSteps(overrides: Record<string, unknown> = {}) {
  const text = (value: string) => ({ type: 'text', text: value });
  return signInModal({
    steps: [
      {
        id: 'first',
        root: {
          type: 'column',
          children: [
            text('First'),
            {
              type: 'button',
              id: 'next',
              text: 'Next',
              actions: [
                {
                  type: 'goToStep',
                  stepId: 'second',
                  branches: [
                    { when: { questionId: 'q', operator: 'exists' }, stepId: 'last' },
                  ],
                },
              ],
            },
          ],
        },
      },
      {
        id: 'second',
        root: {
          type: 'column',
          children: [
            text('Second'),
            { type: 'button', id: 'back', text: 'Back', actions: [{ type: 'back' }] },
          ],
        },
      },
      { id: 'last', root: text('Last') },
    ],
    ...overrides,
  });
}

/** A survey: a required email and a box on `ask`, then a rating submitted on `rate`. */
function survey() {
  const button = (id: string, actions: object[]) => ({
    type: 'button',
    id,
    text: id,
    actions,
  });
  return signInModal({
    steps: [
      {
        id: 'ask',
        root: {
          type: 'column',
          children: [
            {
              type: 'textField',
              questionId: 'email',
              label: 'Email',
              inputType: 'email',
              required: true,
            },
            { type: 'checkbox', questionId: 'copy', label: 'Send me a copy' },
            button('next', [{ type: 'goToStep', stepId: 'rate' }]),
          ],
        },
      },
      {
        id: 'rate',
        root: {
          type: 'column',
          children: [
            {
              type: 'choicePicker',
              questionId: 'rating',
              label: 'Rate us',
              displayStyle: 'stars',
              options: [1, 2, 3].map((value) => ({ value, label: `${value} stars` })),
            },
            button('send', [{ type: 'submit' }]),
            button('back', [{ type: 'back' }]),
          ],
        },
      },
    ],
  });
}

/** A file every SDK passes, copied from Kirora. */
const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`fixtures/${name}.json`, import.meta.url), 'utf8'));

/** A plan picker with a tab for each billing period, then a thank-you. */
const planPicker = () => ({
  ...(fixture('in-app-plan-picker') as {
    steps: {
      root: {
        children: { id?: string; actions?: object[]; tabs?: { children: object[] }[] }[];
      };
    }[];
  }),
  expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
});

/** A stream body from `chunks`, as `fetch` would give it. */
function streamOf(chunks: string[]) {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      chunks.forEach((chunk) => controller.enqueue(encoder.encode(chunk)));
      controller.close();
    },
  });
}

describe('reading server-sent events', () => {
  it('reads named events, skips comments, and joins chunks and data lines', async () => {
    const events: StreamEvent[] = [];
    let activity = 0;
    await readEvents(
      streamOf([
        ': ping\n\nevent: connected\nda',
        'ta: {"streamId":"s1"}\r',
        '\n\r\nevent: delivery\ndata: line one\ndata: line two\n\n',
      ]),
      (event) => events.push(event),
      () => activity++,
    );
    expect(events).toEqual([
      { name: 'connected', data: '{"streamId":"s1"}' },
      { name: 'delivery', data: 'line one\nline two' },
    ]);
    expect(activity).toBe(3);
  });
});

describe('checking a delivery', () => {
  it("draws a component's fallback in place of a type it doesn't know", () => {
    const delivery = signInModal();
    delivery.steps[0]!.root.children.push({
      type: 'carousel',
      fallback: { type: 'text', text: 'Our new reports' },
    } as never);
    const checked = checkDelivery(delivery);
    expect(checked.kind).toBe('ok');
    const root = checked.kind === 'ok' ? checked.delivery.steps[0]!.root : undefined;
    expect(root).toMatchObject({ children: [{}, {}, {}, { type: 'text' }] });
  });

  it('reads a countdown: its end as a time, its units largest first', () => {
    const countdown = (more: object) => {
      const delivery = signInModal();
      delivery.steps[0]!.root.children.push({
        type: 'countdown',
        endsAt: '2027-01-01T08:00:00.000Z',
        labels: { days: 'd', hours: 'h', minutes: 'm', seconds: 's' },
        ...more,
      } as never);
      const checked = checkDelivery(delivery);
      return checked.kind === 'ok'
        ? (checked.delivery.steps[0]!.root as { children: unknown[] }).children[3]
        : checked;
    };
    expect(countdown({ units: ['minutes', 'days'], atZero: 'dismiss' })).toMatchObject({
      type: 'countdown',
      endsAt: Date.parse('2027-01-01T08:00:00.000Z'),
      units: ['days', 'minutes'],
      atZero: 'dismiss',
    });
    expect(countdown({})).toMatchObject({
      units: ['days', 'hours', 'minutes', 'seconds'],
      atZero: 'hide',
    });
    expect(countdown({ endsAt: 'soon' })).toEqual({ kind: 'invalid' });
  });

  it('asks for push only where push is set up, and plays YouTube in its own player', () => {
    const delivery = signInModal();
    const [, secure] = delivery.steps[0]!.root.children as { actions: object[] }[];
    secure!.actions.unshift({ type: 'requestPushPermission' });
    expect(checkDelivery(delivery)).toEqual({
      kind: 'unsupported',
      feature: 'requestPushPermission',
    });
    expect(checkDelivery(delivery, { html: false, push: true }).kind).toBe('ok');

    const video = (src: string, more = {}) => {
      const withVideo = signInModal();
      withVideo.steps[0]!.root.children.push({
        type: 'video',
        id: 'tour',
        src,
        poster: 'https://cdn.example/tour.png',
        label: 'A tour',
        width: 1280,
        height: 720,
        ...more,
      } as never);
      const checked = checkDelivery(withVideo);
      return checked.kind === 'ok'
        ? (checked.delivery.steps[0]!.root as { children: unknown[] }).children[3]
        : checked;
    };
    expect(video('https://youtu.be/dQw4w9WgXcQ')).toMatchObject({
      source: { kind: 'youtube', videoId: 'dQw4w9WgXcQ' },
    });
    expect(video('https://vimeo.com/76979871')).toMatchObject({
      source: { kind: 'vimeo', videoId: '76979871' },
    });
    // An unlisted video's hash, in either address it's shared by.
    for (const url of [
      'https://vimeo.com/76979871/8272103f6e',
      'https://player.vimeo.com/video/76979871?h=8272103f6e',
    ]) {
      expect(video(url)).toMatchObject({
        source: { videoId: '76979871', hash: '8272103f6e' },
      });
    }
    // Only a file plays by itself.
    expect(
      video('https://www.youtube.com/watch?v=dQw4w9WgXcQ', { autoplay: true }),
    ).toEqual({
      kind: 'invalid',
    });
  });

  it('is unsupported with custom HTML unless the site allows it, fallback or not', () => {
    const delivery = signInModal();
    delivery.steps[0]!.root.children.push({
      type: 'html',
      id: 'reports',
      html: '<p>Our new reports</p>',
      title: 'Our new reports',
      fallback: { type: 'text', text: 'Our new reports' },
    } as never);
    expect(checkDelivery(delivery)).toEqual({ kind: 'unsupported', feature: 'html' });
    expect(checkDelivery(delivery, { html: true, push: false }).kind).toBe('ok');
  });

  it('lets an html document ask only for the actions clause 17.4 allows', () => {
    const delivery = checkDelivery(twoSteps());
    if (delivery.kind !== 'ok') {
      throw new Error('twoSteps is invalid');
    }
    const asks = (action: unknown) => htmlAction(action, delivery.delivery)?.type;
    expect(asks({ type: 'goToStep', stepId: 'second' })).toBe('goToStep');
    expect(asks({ type: 'dismiss' })).toBe('dismiss');
    expect(asks({ type: 'goToStep', stepId: 'nowhere' })).toBeUndefined();
    expect(asks({ type: 'submit' })).toBeUndefined();
    expect(asks('dismiss')).toBeUndefined();
  });

  it("is unsupported for a type or action it doesn't know without a fallback", () => {
    const withCarousel = signInModal();
    withCarousel.steps[0]!.root.children.push({ type: 'carousel' } as never);
    expect(checkDelivery(withCarousel)).toEqual({
      kind: 'unsupported',
      feature: 'carousel',
    });

    const withShare = signInModal();
    withShare.steps[0]!.root.children[1] = {
      type: 'button',
      id: 'pick',
      text: 'Pick',
      actions: [{ type: 'shareScreen' }],
    };
    expect(checkDelivery(withShare)).toEqual({
      kind: 'unsupported',
      feature: 'shareScreen',
    });
  });

  it('is unsupported in a mode or format it lacks, and invalid with two timings', () => {
    expect(
      checkDelivery(signInModal({ display: { mode: 'inbox', title: 'New sign-in' } })),
    ).toEqual({ kind: 'unsupported', feature: 'inbox' });
    expect(checkDelivery(signInModal({ format: '2.0' }))).toEqual({
      kind: 'unsupported',
      feature: 'format',
    });
    // A banner needs a position.
    expect(checkDelivery(signInModal({ display: { mode: 'banner' } }))).toEqual({
      kind: 'invalid',
    });
    expect(
      checkDelivery(
        signInModal({
          display: {
            mode: 'modal',
            delay: { value: 2, unit: 'seconds' },
            scrollPercent: 50,
          },
        }),
      ),
    ).toEqual({ kind: 'invalid' });
  });

  it('reads styled text and buttons, with theme colour names or exact hex', () => {
    const styled = signInModal({
      steps: [
        {
          id: 'main',
          root: {
            type: 'column',
            children: [
              {
                type: 'text',
                text: 'Sale',
                fontSize: 28,
                fontWeight: 'bold',
                letterSpacing: 2,
                textTransform: 'uppercase',
              },
              { type: 'list', style: 'numbered', items: ['Pick a size', 'Check out'] },
              { type: 'spacer', height: 16 },
              { type: 'divider', thickness: 2, width: 120, align: 'center' },
              {
                type: 'button',
                id: 'shop',
                text: 'Shop now',
                backgroundColor: '#E11D48',
                textColor: 'background',
                fontSize: 18,
                fontWeight: 'regular',
                shadow: 'medium',
                borderWidth: 2,
                actions: [{ type: 'dismiss' }],
              },
            ],
          },
        },
      ],
    });
    const checked = checkDelivery(styled);
    expect(checked.kind).toBe('ok');
    const root = checked.kind === 'ok' ? checked.delivery.steps[0]!.root : undefined;
    expect(root && 'children' in root ? root.children : []).toMatchObject([
      { type: 'text', fontSize: 28, fontWeight: 'bold', textTransform: 'uppercase' },
      { type: 'list', style: 'numbered', items: ['Pick a size', 'Check out'] },
      { type: 'spacer', height: 16 },
      { type: 'divider', thickness: 2, width: 120, align: 'center' },
      {
        type: 'button',
        backgroundColor: '#E11D48',
        textColor: 'background',
        fontSize: 18,
        fontWeight: 'regular',
      },
    ]);
  });

  it('reads a push primer and extras, and refuses more than 20 extras', () => {
    const checked = checkDelivery(
      signInModal({ pushPrimer: true, extras: { route: 'sale', tier: 'gold' } }),
    );
    expect(checked.kind === 'ok' && checked.delivery).toMatchObject({
      pushPrimer: true,
      extras: { route: 'sale', tier: 'gold' },
    });
    const tooMany = Object.fromEntries(
      Array.from({ length: 21 }, (_, index) => [`key${index}`, 'x']),
    );
    expect(checkDelivery(signInModal({ extras: tooMany }))).toEqual({ kind: 'invalid' });
  });

  it("reads a modal's width and overlay, black at half when only one is given", () => {
    const displayOf = (display: Record<string, unknown>) => {
      const checked = checkDelivery(
        signInModal({ display: { mode: 'modal', ...display } }),
      );
      return checked.kind === 'ok' ? checked.delivery.display : checked;
    };
    expect(
      displayOf({ maxWidth: 560, overlayColor: '#1A73E8', overlayOpacity: 0.3 }),
    ).toMatchObject({ maxWidth: 560, overlay: 'rgba(26,115,232,0.3)' });
    expect(displayOf({ overlayOpacity: 0.8 })).toMatchObject({
      overlay: 'rgba(0,0,0,0.8)',
    });
    expect(displayOf({})).toMatchObject({ maxWidth: undefined, overlay: undefined });
    expect(displayOf({ maxWidth: 100 })).toEqual({ kind: 'invalid' });
  });

  it('is invalid without a required property, or when it is not JSON', () => {
    expect(checkDelivery(signInModal({ theme: { colors: {} } }))).toEqual({
      kind: 'invalid',
    });
    expect(checkDelivery(signInModal({ messageId: 'has spaces' }))).toEqual({
      kind: 'invalid',
    });
    expect(checkDelivery('{not json')).toEqual({ kind: 'invalid' });
  });

  it('refuses an image address that would add a second one in dark mode', () => {
    const image = (darkSrc: string) =>
      checkDelivery(
        signInModal({
          steps: [
            {
              id: 'a',
              root: {
                type: 'image',
                src: 'https://cdn.example.com/a.png',
                darkSrc,
                width: 600,
                height: 300,
                decorative: true,
              },
            },
          ],
        }),
      ).kind;
    expect(image('https://cdn.example.com/a-dark.png')).toBe('ok');
    // srcset would read the second address, on the site's own origin, as a candidate.
    expect(image('https://cdn.example.com/a.png 1x, /account/delete 2x')).toBe('invalid');
  });

  it("takes a component's corner radius up to 999, for a circle", () => {
    const circle = (borderRadius: number) =>
      checkDelivery(
        signInModal({
          steps: [
            {
              id: 'a',
              root: {
                type: 'column',
                width: 140,
                height: 140,
                borderRadius,
                children: [{ type: 'text', text: 'LEVEL 4' }],
              },
            },
          ],
        }),
      ).kind;
    expect(circle(999)).toBe('ok');
    expect(circle(1000)).toBe('invalid');
  });

  it('scrolls only a row, and draws progress only out of more than nothing', () => {
    const withRoot = (root: object) =>
      checkDelivery(signInModal({ steps: [{ id: 'a', root }] })).kind;
    const text = { type: 'text', text: 'Run' };
    expect(withRoot({ type: 'row', scrollable: true, children: [text] })).toBe('ok');
    expect(withRoot({ type: 'column', scrollable: true, children: [text] })).toBe(
      'invalid',
    );
    expect(withRoot({ type: 'progress', value: 3, max: 7, label: 'Days' })).toBe('ok');
    expect(withRoot({ type: 'progress', value: 3, max: 0, label: 'Days' })).toBe(
      'invalid',
    );
  });

  it('keeps the actions of a card, and its id exactly as sent', () => {
    for (const type of ['row', 'column']) {
      const card = {
        type,
        id: 'card_0123456789',
        label: 'Running shoes, $80',
        actions: [{ type: 'openUrl', url: 'https://example.com/shoes' }],
        children: [{ type: 'text', text: 'Running shoes' }],
      };
      const checked = checkDelivery(signInModal({ steps: [{ id: 'a', root: card }] }));
      expect(checked.kind === 'ok' && checked.delivery.steps[0]!.root).toMatchObject({
        id: card.id,
        label: card.label,
        actions: card.actions,
      });
    }
  });

  it('is invalid when an action goes to a step the delivery lacks', () => {
    expect(checkDelivery(twoSteps()).kind).toBe('ok');
    const broken = twoSteps();
    broken.steps.pop();
    expect(checkDelivery(broken)).toEqual({ kind: 'invalid' });
  });

  it('shows the unread count unless the workspace turns it off', () => {
    const theme = signInModal().theme;
    const count = (settings: object) =>
      checkInboxSettings({ settings, theme })?.showUnreadCount;
    expect(count({})).toBe(true);
    expect(count({ showUnreadCount: false })).toBe(false);
  });

  it("keeps the inbox's labels Kirora sends, leaving out only one that isn't right", () => {
    const settings = checkInboxSettings({
      settings: {
        labels: {
          title: { en: 'Updates', fr: 'Nouveautés' },
          emptyText: { en: '' },
          close: 'Close',
        },
      },
      theme: signInModal().theme,
    });
    expect(settings?.labels).toEqual({ title: { en: 'Updates', fr: 'Nouveautés' } });
  });

  it("joins a phone number to its country's code", () => {
    expect(phoneNumber(' (07700) 900-123 ', ['GB', '44'])).toBe('+447700900123');
    // Italy keeps its 0; a + of the customer's own keeps its code.
    expect(phoneNumber('06 1234 5678', ['IT', '39'])).toBe('+390612345678');
    expect(phoneNumber('+1 202 555 0100', ['GB', '44'])).toBe('+1 202 555 0100');
    // Without what is dialled only at home, by the cases every SDK passes.
    const cases = fixture('in-app-phone-numbers') as {
      country: string;
      code: string;
      typed: string;
      answer: string;
    }[];
    expect(cases).toHaveLength(29);
    const question = { type: 'textField', inputType: 'phone' } as Question;
    for (const { country, code, typed, answer } of cases) {
      expect(
        outcomeOf(question, phoneNumber(typed, [country, code]), 'en'),
        `${country} ${typed}`,
      ).toEqual({ answer });
    }
    // Without a country, Kirora reads it in the workspace's.
    expect(phoneNumber('07700 900123')).toBe('07700 900123');
  });

  it('reads the builder additions, and refuses them out of their limits', () => {
    const withChildren = (...children: object[]) => {
      const delivery = signInModal();
      delivery.steps[0]!.root.children.push(...(children as never[]));
      return checkDelivery(delivery).kind;
    };
    const picker = (displayStyle: string, count: number, other: object[] = []) => ({
      type: 'choicePicker',
      questionId: 'how',
      label: 'How was it?',
      displayStyle,
      options: [
        ...Array.from({ length: count }, (_, value) => ({ value, label: String(value) })),
        ...other,
      ],
    });
    const other = (questionId: string) => ({
      value: 'other',
      label: 'Other',
      text: { questionId },
    });
    // Faces: 3 or 5.
    expect(withChildren(picker('emoji', 5))).toBe('ok');
    expect(withChildren(picker('emoji', 4))).toBe('invalid');
    // One "Other", never among faces, its words under an id of their own.
    expect(withChildren(picker('list', 2, [other('why')]))).toBe('ok');
    expect(withChildren(picker('list', 2, [other('why'), other('else')]))).toBe(
      'invalid',
    );
    expect(withChildren(picker('emoji', 2, [other('why')]))).toBe('invalid');
    expect(withChildren(picker('list', 2, [other('how')]))).toBe('invalid');
    // A gradient of 2 to 5 colours.
    const gradient = (stops: number) =>
      checkDelivery(
        signInModal({
          steps: [
            {
              id: 'main',
              root: {
                type: 'column',
                backgroundGradient: {
                  type: 'linear',
                  angle: 90,
                  stops: Array.from({ length: stops }, (_, at) => ({
                    color: 'accent',
                    at: at * 50,
                  })),
                },
                children: [{ type: 'text', text: 'Hi' }],
              },
            },
          ],
        }),
      ).kind;
    expect(gradient(2)).toBe('ok');
    expect(gradient(1)).toBe('invalid');
    // A pattern that isn't one.
    const rule = (value: string) =>
      checkDelivery(
        signInModal({
          pageRules: { include: [{ platform: 'web', match: 'regex', value }] },
        }),
      ).kind;
    expect(rule('^/docs/(start|setup)$')).toBe('ok');
    expect(rule('^/docs/(')).toBe('invalid');
    // A snooze between an hour and 30 days.
    const snooze = (value: number) =>
      withChildren({
        type: 'button',
        id: 'later',
        text: 'Later',
        actions: [{ type: 'snooze', for: { value, unit: 'days' } }],
      });
    expect(snooze(1)).toBe('ok');
    expect(snooze(31)).toBe('invalid');
    // It leaves as it came unless it says otherwise.
    const checked = checkDelivery(signInModal({ animation: { enter: 'scale' } }));
    expect(checked.kind === 'ok' && checked.delivery.animation.exit).toBe('scale');
  });

  it("reads a tour's steps, and refuses them outside a tooltip", () => {
    const tour = (mode: string, step: object) =>
      checkDelivery(
        signInModal({
          display: { mode, elementId: 'search', spotlight: { padding: 4 } },
          steps: [
            { id: 'one', root: { type: 'text', text: 'Search here' } },
            { id: 'two', root: { type: 'text', text: 'Filter here' }, ...step },
          ],
        }),
      );
    const checked = tour('tooltip', { target: { elementId: 'filter', position: 'end' } });
    expect(checked.kind === 'ok' && checked.delivery.steps[1]!.target).toEqual({
      elementId: 'filter',
      position: 'end',
    });
    expect(checked.kind === 'ok' && checked.delivery.display.spotlight).toEqual({
      padding: 4,
      borderRadius: 8,
      overlay: 'rgba(0,0,0,.5)',
    });
    expect(tour('modal', { target: { elementId: 'filter' } }).kind).toBe('invalid');
    // A step's pages only include.
    const pages = (pageRules: object) => tour('tooltip', { pageRules }).kind;
    expect(pages({ include: [{ platform: 'web', value: '/checkout' }] })).toBe('ok');
    expect(pages({ exclude: [{ platform: 'web', value: '/checkout' }] })).toBe('invalid');
  });

  it('refuses what format 1.0 forbids of its additions', () => {
    const withChildren = (...children: object[]) => {
      const delivery = signInModal();
      delivery.steps[0]!.root.children.push(...(children as never[]));
      return checkDelivery(delivery).kind;
    };
    const field = (questionId: string, more: object) => ({
      type: 'textField',
      questionId,
      label: questionId,
      ...more,
    });
    const scale = (more: object = {}) => ({
      type: 'choicePicker',
      questionId: 'score',
      label: 'Score',
      displayStyle: 'scale',
      submitOnChoose: true,
      options: [0, 1, 2].map((value) => ({ value, label: String(value) })),
      ...more,
    });
    // Autofill suits the answer it fills.
    expect(
      withChildren(field('email', { inputType: 'email', autocomplete: 'email' })),
    ).toBe('ok');
    expect(
      withChildren(field('name', { inputType: 'email', autocomplete: 'given-name' })),
    ).toBe('invalid');
    // An answer on choosing stands for submit: never beside another question.
    expect(withChildren(scale())).toBe('ok');
    expect(withChildren(scale(), field('why', {}))).toBe('invalid');
    // Nor on any tab, though two tabs may each ask that way.
    const tabs = (...panels: object[][]) => ({
      type: 'tabs',
      tabs: panels.map((children, index) => ({ label: `Tab ${index}`, children })),
    });
    const other = scale({ questionId: 'other' });
    expect(withChildren(tabs([scale()], [other]))).toBe('ok');
    expect(withChildren(tabs([scale()], [other, field('why', {})]))).toBe('invalid');
    expect(withChildren(tabs([field('why', {})], [other]), field('who', {}))).toBe(
      'invalid',
    );
    // A checkbox's links only open.
    const consent = (action: object) => ({
      type: 'checkbox',
      id: 'consent',
      questionId: 'consent',
      label: 'I agree to the privacy policy',
      spans: [{ text: 'I agree to the ' }, { text: 'privacy policy', actions: [action] }],
    });
    expect(
      withChildren(consent({ type: 'openUrl', url: 'https://shop.example/p' })),
    ).toBe('ok');
    expect(withChildren(consent({ type: 'dismiss' }))).toBe('invalid');
    // A country picker is for a phone number, starting at one of its countries.
    const phone = (more: object) =>
      field('phone', { inputType: 'phone', countryPicker: true, ...more });
    const countries = [
      ['GB', '44'],
      ['NG', '234'],
    ];
    expect(withChildren(phone({ countries, defaultCountry: 'NG' }))).toBe('ok');
    expect(withChildren(phone({ countries, defaultCountry: 'US' }))).toBe('invalid');
    expect(withChildren(phone({}))).toBe('invalid');
    expect(
      withChildren(field('name', { inputType: 'text', countryPicker: true, countries })),
    ).toBe('invalid');
    // A step's next is one of its steps.
    const leadsNowhere = twoSteps();
    (leadsNowhere.steps[1] as { next?: string }).next = 'nowhere';
    expect(checkDelivery(leadsNowhere)).toEqual({ kind: 'invalid' });
  });

  it('compares answers in conditions, false for a question not answered', () => {
    const answers = { plan: 'pro', seats: 5, tags: ['a'] };
    const is = (condition: object) => conditionHolds(condition as never, answers);
    expect(is({ questionId: 'plan', operator: 'equals', value: 'pro' })).toBe(true);
    expect(is({ questionId: 'seats', operator: 'equals', value: '5' })).toBe(false);
    expect(is({ questionId: 'seats', operator: 'gte', value: 5 })).toBe(true);
    expect(is({ questionId: 'seats', operator: 'lte', value: 4 })).toBe(false);
    expect(is({ questionId: 'tags', operator: 'contains', value: 'a' })).toBe(true);
    expect(is({ questionId: 'none', operator: 'exists' })).toBe(false);
    expect(
      is({
        any: [
          { questionId: 'none', operator: 'exists' },
          { questionId: 'plan', operator: 'exists' },
        ],
      }),
    ).toBe(true);
    expect(
      is({
        all: [
          { questionId: 'none', operator: 'exists' },
          { questionId: 'plan', operator: 'exists' },
        ],
      }),
    ).toBe(false);
  });

  it('keeps answers within what Kirora accepts', () => {
    const checked = checkDelivery(survey());
    if (checked.kind !== 'ok') {
      throw new Error(checked.kind);
    }
    const [email] = questionsIn(checked.delivery.steps[0]!.root) as [Question];
    const text = { ...email, inputType: 'text', maxLength: 1_000 } as Question;
    // Entered past the field's limit, as a script or an old stored entry could.
    const long = `${'a'.repeat(999)}😀b`;
    expect(outcomeOf(text, long, 'en')).toEqual({ answer: 'a'.repeat(999) });

    const choice = (value: string) =>
      checkDelivery(
        signInModal({
          steps: [
            {
              id: 'a',
              root: {
                type: 'choicePicker',
                questionId: 'plan',
                label: 'Plan',
                options: [
                  { value, label: 'One' },
                  { value: 'two', label: 'Two' },
                ],
              },
            },
          ],
        }),
      ).kind;
    expect(choice('x'.repeat(100))).toBe('ok');
    expect(choice('x'.repeat(101))).toBe('invalid');
  });

  it('reads Arabic and Persian digits, and a code dialled with 00', () => {
    const field = (inputType: string) =>
      ({ type: 'textField', inputType, decimalPlaces: 0, maxLength: 100 }) as Question;
    expect(outcomeOf(field('number'), '١٢٣', 'en')).toEqual({ answer: 123 });
    expect(outcomeOf(field('phone'), '۰۹۱۲۳۴۵۶۷۸۹', 'fa')).toEqual({
      answer: '09123456789',
    });
    expect(phoneNumber('00 234 803 555 0100', ['GB', '44'])).toBe('+2348035550100');
    expect(phoneNumber('٠٥٠ ١٢٣ ٤٥٦٧', ['SA', '966'])).toBe('+966501234567');
  });

  it('reads entries as answers, and finds what blocks a step', () => {
    const checked = checkDelivery(survey());
    if (checked.kind !== 'ok') {
      throw new Error(checked.kind);
    }
    const [email, copy] = questionsIn(checked.delivery.steps[0]!.root) as [
      Question,
      Question,
    ];
    const field = (inputType: string, more = {}) =>
      ({ ...email, inputType, ...more }) as Question;
    const outcome = (question: Question, entry: string, language = 'en') =>
      outcomeOf(question, entry, language);

    expect(outcome(email, ' a@shop.example ')).toEqual({ answer: 'a@shop.example' });
    expect(outcome(email, 'a@shop')).toEqual({ invalid: true });
    expect(outcome(field('phone'), '+44 (20) 7946-0958')).toEqual({
      answer: '+442079460958',
    });
    expect(outcome(field('number'), '25,000')).toEqual({ answer: 25000 });
    expect(outcome(field('number', { decimalPlaces: 1 }), '1.234,5', 'de')).toEqual({
      answer: 1234.5,
    });
    expect(outcome(field('number'), '2.5')).toEqual({ invalid: true });
    // A comma or dot that can't be grouping is another language's decimal separator.
    const decimal = field('number', { decimalPlaces: 2 });
    expect(outcome(decimal, '3,5')).toEqual({ answer: 3.5 });
    expect(outcome(decimal, '3.5', 'de')).toEqual({ answer: 3.5 });
    expect(outcome(decimal, '1,2,3')).toEqual({ invalid: true });
    expect(outcome(decimal, '1.234,5')).toEqual({ invalid: true });
    expect(outcome(decimal, '1234,56')).toEqual({ answer: 1234.56 });
    // Swiss German has no comma of its own.
    expect(outcome(decimal, '3,5', 'de-CH')).toEqual({ answer: 3.5 });
    expect(outcome(decimal, '12,34,567.5', 'en-IN')).toEqual({ answer: 1234567.5 });
    // An option a newer revision dropped is no answer.
    const rating = questionsIn(
      (checkDelivery(survey()) as { delivery: Delivery }).delivery.steps[1]!.root,
    )[0]!;
    expect(outcomeOf(rating, [9], 'en')).toEqual({ empty: true });
    expect(outcomeOf(rating, [2], 'en')).toEqual({ answer: 2 });
    const atLeast = field('text', { minLength: 3 });
    expect(outcome(atLeast, 'ok')).toEqual({ invalid: true });
    expect(problemOf(atLeast, outcome(atLeast, 'ok'))).toBe(
      'Enter at least 3 characters',
    );
    // As people count characters: two emoji are two, not four.
    expect(outcome(atLeast, '👍👍')).toEqual({ invalid: true });
    expect(problemOf(email, outcome(email, ''))).toBe('Answer this question');
    // A box is answered unticked, and blocks only when required.
    expect(outcomeOf(copy, undefined, 'en')).toEqual({ answer: false });
    expect(problemOf(copy, { answer: false })).toBeUndefined();

    const duplicate = JSON.stringify(survey()).replace('"rating"', '"email"');
    expect(checkDelivery(JSON.parse(duplicate))).toEqual({ kind: 'invalid' });
  });

  it("says when an inbox message was sent, short, in the message's language", () => {
    const now = new Date(2026, 11, 19, 15, 30).getTime();
    const at = (...parts: [number, number, number, number?, number?]) =>
      new Date(...parts).getTime();
    expect(sentWhen(now - 20_000, 'en', now)).toBe('now');
    // A language tag the browser refuses still gives a time.
    expect(sentOn(now, 'pt_BR')).toBe(new Date(now).toLocaleString());
    expect(sentWhen(now - 2 * 60_000, 'en', now)).toBe('2 min');
    expect(sentWhen(now - 3 * 3_600_000, 'en', now)).toBe('3 h');
    // Yesterday by the calendar, even if less than a day ago.
    expect(sentWhen(at(2026, 11, 18, 23, 50), 'en', now)).toBe('Yesterday');
    expect(sentWhen(at(2026, 11, 15, 9), 'en-GB', now)).toBe('Tue');
    expect(sentWhen(at(2026, 11, 2, 9), 'en-GB', now)).toBe('2 Dec');
    expect(sentWhen(at(2025, 11, 2, 9), 'en-GB', now)).toBe('2 Dec 2025');
    expect(sentWhen(at(2026, 11, 18, 9), 'de', now)).toBe('Gestern');
  });

  it('matches page rules by path, with an asterisk for any text', () => {
    const rules = {
      include: [{ platform: 'web', value: '/pricing*' }],
      exclude: [{ platform: 'any', value: '/pricing/enterprise' }],
    };
    expect(matchesPage(rules, '/pricing/', '')).toBe(true);
    expect(matchesPage(rules, '/pricing/teams', '')).toBe(true);
    expect(matchesPage(rules, '/pricing/enterprise', '')).toBe(false);
    expect(matchesPage(rules, '/about', '')).toBe(false);
    expect(matchesPage(undefined, '/about', '')).toBe(true);
  });

  it('matches several asterisks against a long path without holding up the page', () => {
    const rule = (value: string) => ({ include: [{ platform: 'web' as const, value }] });
    expect(matchesPage(rule('/a*b*b'), '/a/b', '')).toBe(false);
    expect(matchesPage(rule('/a*b*b'), '/a/bb', '')).toBe(true);
    const started = performance.now();
    const path = `/${'a'.repeat(1_200)}`;
    expect(matchesPage(rule('/*a*a*b'), path, '')).toBe(false);
    expect(performance.now() - started).toBeLessThan(200);
  });

  it("doesn't let a slow pattern hold up the page", () => {
    const matches = (value: string, path: string) => {
      const rule = { platform: 'web', value, match: 'regex' };
      const checked = checkDelivery(signInModal({ pageRules: { include: [rule] } }));
      return checked.kind === 'ok' && matchesPage(checked.delivery.pageRules, path, '');
    };
    const long = `/${'a'.repeat(1_500)}`;
    const started = performance.now();
    for (const slow of ['^/(a+)+$', '(a|a)*b', '(a?){30}b', '.*.*.*.*b', '^.*.*.*b']) {
      expect(matches(slow, `${long}!`)).toBe(false);
    }
    expect(performance.now() - started).toBeLessThan(1_000);
    // Ordinary ones still match, groups, repeats and all.
    expect(matches('^/docs/(start|setup)(/.*)?$', '/docs/setup/web')).toBe(true);
    expect(matches('^/(?:[a-z]{2}/)?shop/[^/]+/edit$', '/en/shop/blue-shoes/edit')).toBe(
      true,
    );
    expect(matches('^/(ab)+/.+/.+$', '/abab/orders/12')).toBe(true);
    expect(matches('a.*b', long)).toBe(false);
  });

  it('tries ordinary patterns on long addresses, and hides where it cannot tell', () => {
    const shows = (pageRules: object, path: string, query = '') => {
      const checked = checkDelivery(signInModal({ pageRules }));
      return (
        checked.kind === 'ok' && matchesPage(checked.delivery.pageRules, path, query)
      );
    };
    const rule = (value: string) => [{ platform: 'web', value, match: 'regex' }];
    const query = `?q=${'shoes'.repeat(20)}&utm_source=mail&utm_campaign=december`;
    expect(
      shows(
        { include: rule('/search\\?.*utm_source=.*&utm_campaign=.*') },
        '/en/search',
        query,
      ),
    ).toBe(true);
    const ad = `?utm_source=search&utm_campaign=december&gclid=${'a1b2'.repeat(30)}`;
    expect(
      shows({ include: rule('\\?.*utm_source=.*&utm_campaign=.*') }, '/products', ad),
    ).toBe(true);
    const review = `/en/shop/${'a'.repeat(120)}/products/blue-shoes/reviews/12`;
    const reviews = rule('/(en|de)/.*/products/.*/reviews/.*');
    expect(shows({ include: reviews }, review)).toBe(true);
    expect(shows({ exclude: reviews }, review)).toBe(false);
    // Too slow to try: on neither side is it shown where it may not belong.
    const slow = rule(`^/${'(a|a)'.repeat(26)}$`);
    const started = performance.now();
    expect(shows({ include: slow }, `/${'a'.repeat(27)}`)).toBe(false);
    expect(shows({ exclude: slow }, `/${'a'.repeat(27)}`)).toBe(false);
    expect(performance.now() - started).toBeLessThan(200);
  });

  it('takes a plan picker shared by tabs, and refuses what may not be passed on', () => {
    expect(checkDelivery(fixture('in-app-plan-picker')).kind).toBe('ok');
    for (const name of [
      'typed-answer-in-link',
      'same-option-in-two-tabs',
      'auto-dismiss-with-question',
    ]) {
      const { delivery } = fixture(`in-app-refused/${name}`) as { delivery: unknown };
      expect([name, checkDelivery(delivery).kind]).toEqual([name, 'invalid']);
    }
    // An answer to a question the message doesn't have: it still shows.
    const gone = planPicker();
    gone.steps[0]!.root.children.push({
      type: 'button',
      id: 'gone',
      text: 'Go',
      actions: [
        {
          type: 'openUrl',
          url: 'https://acme.test',
          answerParameters: [{ name: 'size', questionId: 'size' }],
        },
      ],
    } as never);
    expect(checkDelivery(gone).kind).toBe('ok');
    // The same id outside one block's tabs is still two questions.
    const twice = planPicker();
    const { children } = twice.steps[0]!.root;
    children.push(children[1]!.tabs![0]!.children[0]!);
    expect(checkDelivery(twice).kind).toBe('invalid');
  });

  it('adds answers to a link as every SDK does', () => {
    const cases = fixture('in-app-answer-links') as {
      case: string;
      url: string;
      answerParameters: { name: string; questionId: string }[];
      answers: Record<string, string | number>;
      opens: string;
    }[];
    expect(cases.length).toBeGreaterThan(0);
    for (const { case: name, url, answerParameters, answers, opens } of cases) {
      const given = answerParameters
        .filter(({ questionId }) => questionId in answers)
        .map(({ name, questionId }): [string, string] => [
          name,
          String(answers[questionId]),
        ]);
      expect([name, withParameters(url, given)]).toEqual([name, opens]);
    }
    // Half an emoji can't be encoded, and must not throw.
    expect(withParameters('https://a.test', [['q', '\uD83D']])).toBe(
      'https://a.test?q=%EF%BF%BD',
    );
  });

  it('handles values from a later format as every SDK does', () => {
    const cases = fixture('in-app-unknown-values') as {
      case: string;
      expected: string;
      delivery: unknown;
    }[];
    expect(cases.length).toBeGreaterThan(0);
    for (const { case: name, expected, delivery } of cases) {
      const checked = checkDelivery(delivery);
      // Its rule is for the web: another platform's to iOS and Android, but not here.
      const ours = name === 'page-rule-match-other-platform';
      expect([name, checked.kind]).toEqual([
        name,
        expected === 'unsupported' || ours ? 'unsupported' : 'ok',
      ]);
      const drawn = JSON.stringify(checked);
      if (expected === 'fallback') {
        expect(drawn).not.toContain('startsWith');
        expect(drawn).not.toContain('"none":[');
      } else if (expected === 'drawnWithout') {
        expect(drawn).not.toContain('"stops"');
      } else if (expected === 'drawnWithDefault') {
        expect(drawn).toMatch(/"position":"(center|auto)"/);
      }
    }
  });

  it("ignores whatever another platform's page rule holds", () => {
    const only = (...include: unknown[]) =>
      checkDelivery(signInModal({ pageRules: { include } }));
    const theirs = [
      { platform: 'ios', value: '/sale', match: 'glob' },
      { platform: 'android', value: '(?i)^/sale', match: 'regex' },
    ];
    const shows = (checked: ReturnType<typeof only>, path: string) =>
      checked.kind === 'ok' && matchesPage(checked.delivery.pageRules, path, '');
    const both = only(...theirs, { platform: 'web', value: '/shop' });
    expect(both.kind).toBe('ok');
    expect(shows(both, '/shop')).toBe(true);
    // Only for their pages: still nowhere on the web.
    expect(only(...theirs).kind).toBe('ok');
    expect(shows(only(...theirs), '/sale')).toBe(false);
  });

  it('matches a pattern against the path, and only on the domains listed', () => {
    const checked = checkDelivery(
      signInModal({
        pageRules: {
          include: [
            { platform: 'web', value: '^/docs/(start|setup)$', match: 'regex' },
            { platform: 'web', value: '\\?plan=pro', match: 'regex' },
          ],
          domains: ['shop.example', '*.staging.example'],
        },
      }),
    );
    const rules = checked.kind === 'ok' ? checked.delivery.pageRules : undefined;
    expect(rules).toBeDefined();
    expect(matchesPage(rules, '/docs/setup', '', 'shop.example')).toBe(true);
    expect(matchesPage(rules, '/docs/other', '', 'shop.example')).toBe(false);
    // The query too, for a pattern that asks for a `?`.
    expect(matchesPage(rules, '/pricing', '?plan=pro', 'shop.example')).toBe(true);
    expect(matchesPage(rules, '/docs/start', '', 'eu.staging.example')).toBe(true);
    expect(matchesPage(rules, '/docs/start', '', 'staging.example')).toBe(false);
    expect(matchesPage(rules, '/docs/start', '', 'other.example')).toBe(false);
    // A domain is a host name: an address with a scheme is refused, as Kirora does.
    const on = (domains: string[]) =>
      checkDelivery(signInModal({ pageRules: { domains } })).kind;
    expect(on(['Shop.example', '*.staging.example'])).toBe('ok');
    expect(on(['https://shop.example'])).toBe('invalid');
  });

  it('ignores a slash at the end of the rule and of the page', () => {
    const pricing = { include: [{ platform: 'web' as const, value: '/pricing/' }] };
    expect(matchesPage(pricing, '/pricing', '')).toBe(true);
    expect(matchesPage(pricing, '/pricing/', '')).toBe(true);
    const docs = { include: [{ platform: 'web' as const, value: '/docs/*' }] };
    expect(matchesPage(docs, '/docs/', '')).toBe(true);
    expect(matchesPage(docs, '/docs/start', '')).toBe(true);
    expect(matchesPage(docs, '/documents', '')).toBe(false);
  });
});

/** A request's JSON body, with the reports of `POST /in-app/reports`. */
type SentBody = Record<string, unknown> & { reports: Record<string, unknown>[] };
type Sent = {
  path: string;
  query?: string;
  body: SentBody;
  sdk: string | undefined;
  authorization?: string;
  signal?: AbortSignal;
};

/**
 * A browser page and a Kirora that streams in-app messages: `stream()` writes events to
 * the open stream, `confirm` answers each Confirm.
 */
function inAppSite() {
  const assign = vi.fn();
  vi.stubGlobal('location', Object.assign(new URL('https://shop.example/'), { assign }));
  vi.stubGlobal('document', {
    title: 'Shop',
    referrer: '',
    cookie: '',
    visibilityState: 'visible',
    querySelector: () => null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  });
  vi.stubGlobal('history', { pushState: () => undefined, replaceState: () => undefined });
  vi.stubGlobal('addEventListener', () => undefined);
  vi.stubGlobal('removeEventListener', () => undefined);
  // No Web Locks: this tab holds its own stream.
  vi.stubGlobal('navigator', { onLine: true });

  const encoder = new TextEncoder();
  const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
  const sent: Sent[] = [];
  const site = {
    assign,
    sent,
    confirm: (): unknown => ({ decision: 'show', serverTime: new Date().toISOString() }),
    /** The status Kirora answers reports with instead of taking them, if any. */
    reportsDown: 0,
    /** The next answer for a path, held back until the test gives it. */
    held: new Map<string, Promise<Response>>(),
    /** Answers for the next connects, in turn; then each opens a stream. */
    connectStatuses: [] as (number | Response)[],
    stream(name: string, data: unknown) {
      streams
        .at(-1)!
        .enqueue(encoder.encode(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`));
    },
    endStream: () => streams.at(-1)!.close(),
    connects: () => sent.filter(({ path }) => path === '/in-app/connect'),
    confirms: () => sent.filter(({ path }) => path.endsWith('/confirm')),
    reports: () =>
      sent
        .filter(({ path }) => path === '/in-app/reports')
        .flatMap(({ body }) => body.reports),
  };
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    const path = new URL(url).pathname.replace('/client/v1', '');
    const headers = init.headers as Record<string, string>;
    const body = (init.body ? JSON.parse(String(init.body)) : {}) as SentBody;
    sent.push({
      path,
      query: new URL(url).search,
      body,
      sdk: headers['kirora-sdk'],
      authorization: headers.authorization,
      signal: init.signal ?? undefined,
    });
    if (path === '/visitors') {
      const held = site.held.get(path);
      if (held) {
        site.held.delete(path);
        return held;
      }
      const claims = btoa(JSON.stringify({ vid: 'visitor-1' })).replace(/=+$/, '');
      return Promise.resolve(
        Response.json({
          data: {
            visitorToken: `header.${claims}.signature`,
            expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          },
        }),
      );
    }
    if (path === '/in-app/connect') {
      const status = site.connectStatuses.shift();
      if (status !== undefined) {
        return Promise.resolve(
          typeof status === 'number' ? new Response(null, { status }) : status,
        );
      }
      const stream = new ReadableStream<Uint8Array>({
        start: (controller) => {
          streams.push(controller);
        },
      });
      init.signal?.addEventListener('abort', () => {
        try {
          stream.cancel().catch(() => undefined);
        } catch {
          // Already closed.
        }
      });
      return Promise.resolve(new Response(stream));
    }
    if (path.endsWith('/confirm')) {
      return Promise.resolve(site.confirm()).then((data) =>
        data instanceof Response ? data : Response.json({ data }),
      );
    }
    const held = site.held.get(path);
    if (held) {
      site.held.delete(path);
      return held;
    }
    if (path === '/in-app/reports' && site.reportsDown) {
      return Promise.resolve(new Response(null, { status: site.reportsDown }));
    }
    if (path === '/in-app/reports') {
      return Promise.resolve(
        Response.json({
          data: { reportIds: body.reports.map(({ reportId }) => reportId) },
        }),
      );
    }
    if (path === '/events/batch') {
      return Promise.resolve(accepted(init.body));
    }
    return Promise.resolve(new Response(null, { status: 204 }));
  });
  return site;
}

async function signedIn(
  site: ReturnType<typeof inAppSite>,
  options: Partial<ConstructorParameters<typeof Kirora>[0]> = {},
) {
  // In-app messages are on by default.
  const kirora = new Kirora({ clientKey: 'kirora_pk_a', logLevel: 'none', ...options });
  clients.push(kirora);
  const connects = site.connects().length;
  await kirora.identify(tokenFor('alice'));
  await vi.waitFor(() => expect(site.connects()).toHaveLength(connects + 1));
  site.stream('connected', {
    streamId: 'str_1',
    serverTime: new Date().toISOString(),
    unchanged: false,
  });
  return kirora;
}

/** Waits out the 300 ms in which a step that has just come in takes no taps. */
const stepSettled = () => new Promise((resolve) => setTimeout(resolve, 320));
/** Time for requests and other tabs to answer, where nothing should happen. */
const aMoment = () => new Promise((resolve) => setTimeout(resolve, 60));

const visitorSite = () =>
  new Kirora({ clientKey: 'kirora_pk_a', logLevel: 'none', inApp: { visitors: true } });

const visitorAsks = (site: ReturnType<typeof inAppSite>) =>
  site.sent.filter(({ path }) => path === '/visitors');

describe('in-app messages', () => {
  it('shows visitors messages once they consent, connects again on the next page when there is nothing yet, and hands the visitor over at sign-in', async () => {
    const site = inAppSite();
    const kirora = new Kirora({
      clientKey: 'kirora_pk_a',
      logLevel: 'none',
      inApp: { visitors: true },
    });
    clients.push(kirora);
    // Not without the visitor's own yes.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(site.sent.filter(({ path }) => path === '/visitors')).toHaveLength(0);

    kirora.setTrackingConsent(true);
    await vi.waitFor(() => expect(site.connects()).toHaveLength(1));
    const [askedForToken] = site.sent.filter(({ path }) => path === '/visitors');
    expect(askedForToken!.authorization).toBeUndefined();
    const visitorToken = site.connects()[0]!.authorization!.replace('Visitor ', '');
    expect(site.connects()[0]!.authorization).toMatch(/^Visitor header\./);
    expect(site.connects()[0]!.body).toMatchObject({
      visit: { url: 'https://shop.example/', returning: false },
    });

    // Nothing for them here: no connect until another page, 2 seconds on at least.
    site.stream('visitorPending', {});
    site.endStream();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(site.connects()).toHaveLength(1);
    // A token in the address or the referrer's fragment never leaves the page.
    vi.stubGlobal(
      'location',
      Object.assign(new URL('https://shop.example/sale#access_token=secret'), {
        assign: vi.fn(),
      }),
    );
    vi.stubGlobal('document', {
      ...document,
      referrer: 'https://mail.example/link#token=secret',
    });
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 3_000);
    (kirora as unknown as { inApp: { evaluate(): void } }).inApp.evaluate();
    await vi.waitFor(() => expect(site.connects()).toHaveLength(2));
    expect(site.connects()[1]!.body).toMatchObject({
      visit: {
        url: 'https://shop.example/sale',
        referrer: 'https://mail.example/link',
        returning: true,
      },
    });
    vi.mocked(Date.now).mockRestore();

    // Signing in brings the visitor's token on the user's first connect, once.
    await kirora.identify(tokenFor('alice'));
    await vi.waitFor(() => expect(site.connects()).toHaveLength(3));
    expect(site.connects()[2]!.authorization).toMatch(/^Bearer /);
    expect(site.connects()[2]!.body).toMatchObject({ visitorToken });
  });

  it("sends a visitor's reports with their token, and makes a new visitor after logout", async () => {
    const site = inAppSite();
    const kirora = new Kirora({
      clientKey: 'kirora_pk_a',
      logLevel: 'none',
      inApp: { visitors: true },
    });
    clients.push(kirora);
    kirora.setTrackingConsent(true);
    await vi.waitFor(() => expect(site.connects()).toHaveLength(1));
    site.stream('connected', {
      streamId: 'str_1',
      serverTime: new Date().toISOString(),
      unchanged: false,
    });
    site.stream('delivery', signInModal());
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    screen.drawn[0]!.handlers.close(false);
    await vi.waitFor(() => expect(site.reports()).not.toHaveLength(0));
    expect(
      site.sent.find(({ path }) => path === '/in-app/reports')!.authorization,
    ).toMatch(/^Visitor /);

    await kirora.identify(tokenFor('alice'));
    await vi.waitFor(() => expect(site.connects()).toHaveLength(2));
    await kirora.logout();
    // Whoever uses the browser next is a visitor again.
    await vi.waitFor(() => expect(site.connects()).toHaveLength(3));
    expect(site.connects()[2]!.authorization).toMatch(/^Visitor /);
  });

  it('drops a visitor token that arrives after consent is withdrawn', async () => {
    const site = inAppSite();
    let answer!: (response: Response) => void;
    site.held.set('/visitors', new Promise((resolve) => (answer = resolve)));
    const kirora = new Kirora({
      clientKey: 'kirora_pk_a',
      logLevel: 'none',
      inApp: { visitors: true },
    });
    clients.push(kirora);
    kirora.setTrackingConsent(true);
    await vi.waitFor(() =>
      expect(site.sent.filter(({ path }) => path === '/visitors')).toHaveLength(1),
    );
    kirora.setTrackingConsent(false);
    const claims = btoa(JSON.stringify({ vid: 'visitor-1' })).replace(/=+$/, '');
    answer(
      Response.json({
        data: {
          visitorToken: `header.${claims}.signature`,
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        },
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(site.connects()).toHaveLength(0);
  });

  /** Signs in with a token the app can renew, and holds back the next one. */
  function renewable() {
    let give: ((token: string) => void) | undefined;
    let asked = 0;
    return {
      fetchUserToken: () =>
        asked++ === 0
          ? Promise.resolve(tokenFor('alice'))
          : new Promise<string>((resolve) => (give = resolve)),
      waiting: () => vi.waitFor(() => expect(give).toBeDefined(), 3000),
      renew: () => give!(tokenFor('alice', '-2')),
    };
  }

  it("leaves the visitor's token out when consent goes while the user's is renewed", async () => {
    const site = inAppSite();
    const token = renewable();
    const { fetchUserToken } = token;
    const kirora = new Kirora({
      clientKey: 'kirora_pk_a',
      logLevel: 'none',
      fetchUserToken,
    });
    clients.push(kirora);
    const { namespace } = (kirora as unknown as { api: { namespace: string } }).api;
    const visitor = `h.${btoa(JSON.stringify({ vid: 'one' }))}.s`;
    localStorage.setItem(`kirora:visitor:${namespace}`, visitor);
    site.connectStatuses.push(401);
    await kirora.identify();
    await token.waiting();
    expect(site.connects().map(({ body }) => body.visitorToken)).toEqual([visitor]);

    kirora.setTrackingConsent(false);
    token.renew();

    await vi.waitFor(() => expect(site.connects()).toHaveLength(2));
    expect(site.connects()[1]!.body).not.toHaveProperty('visitorToken');
  });

  it('starts no report or event call cancelled while the token was renewed', async () => {
    const site = inAppSite();
    const token = renewable();
    const { fetchUserToken } = token;
    const kirora = new Kirora({
      clientKey: 'kirora_pk_a',
      logLevel: 'none',
      fetchUserToken,
    });
    clients.push(kirora);
    await kirora.identify();
    await vi.waitFor(() => expect(site.connects()).toHaveLength(1));
    site.stream('connected', {
      streamId: 'str_1',
      serverTime: new Date().toISOString(),
      unchanged: false,
    });
    site.reportsDown = 401;
    site.stream('delivery', signInModal());
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    screen.drawn[0]!.handlers.inView(true);
    await token.waiting();
    kirora.track('Pricing Viewed');
    const flushed = kirora.flush();
    await aMoment();
    // A browser's fetch() makes no call when its signal is already aborted.
    const started: string[] = [];
    const answer = fetch;
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
      if (init.signal?.aborted) {
        return Promise.reject(new DOMException('', 'AbortError'));
      }
      started.push(new URL(url).pathname);
      return answer(url, init);
    });

    kirora.setTrackingConsent(false);
    token.renew();
    await flushed;
    await aMoment();

    expect(started).toEqual([]);
  });

  it.each([
    ['withdraws it', false],
    ['withdraws it and gives it again', true],
  ])(
    'sends no event, or report needing consent, from before another tab %s during a token wait',
    async (_, again) => {
      const site = inAppSite();
      const token = renewable();
      const { fetchUserToken } = token;
      const kirora = new Kirora({
        clientKey: 'kirora_pk_a',
        logLevel: 'none',
        fetchUserToken,
      });
      clients.push(kirora);
      await kirora.identify();
      await vi.waitFor(() => expect(site.connects()).toHaveLength(1));
      site.stream('connected', {
        streamId: 'str_1',
        serverTime: new Date().toISOString(),
        unchanged: false,
      });
      site.reportsDown = 401;
      site.stream('delivery', survey());
      await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
      await stepSettled();
      screen.drawn[0]!.handlers.inView(true);
      await token.waiting();
      kirora.track('Pricing Viewed');
      const flushed = kirora.flush();
      const { handlers } = screen.drawn[0]!;
      handlers.entered('email', 'a@shop.example');
      handlers.activate('next', [{ type: 'submit' }, { type: 'dismiss' }]);
      await aMoment();
      const started: unknown[] = [];
      const answer = fetch;
      vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
        if (init.signal?.aborted) {
          return Promise.reject(new DOMException('', 'AbortError'));
        }
        if (url.endsWith('/events/batch')) {
          started.push('events');
        } else if (url.endsWith('/in-app/reports')) {
          const { reports } = JSON.parse(String(init.body)) as SentBody;
          started.push(...reports.map(({ type }) => type));
        }
        return answer(url, init);
      });

      // Another tab says no: only the shared storage changes here.
      const { namespace } = (kirora as unknown as { api: { namespace: string } }).api;
      if (again) {
        const tab = new Kirora({
          clientKey: 'kirora_pk_a',
          logLevel: 'none',
          inApp: false,
        });
        clients.push(tab);
        tab.setTrackingConsent(false);
        await aMoment();
        tab.setTrackingConsent(true);
      } else {
        localStorage.setItem(`kirora:tracking-consent:${namespace}`, 'refused');
      }
      site.reportsDown = 0;
      token.renew();
      // What the customer entered still goes.
      await vi.waitFor(() => expect(started).toContain('completed'));
      await flushed;
      await aMoment();
      for (const type of ['events', 'stepViewed', 'displayed', 'clicked']) {
        expect(started).not.toContain(type);
      }
    },
  );

  it('lets another tab connect while this one waits for a page with something to show', async () => {
    const site = inAppSite();
    vi.stubGlobal('navigator', { onLine: true, locks: fakeLocks() });
    const tab = () => {
      const kirora = new Kirora({
        clientKey: 'kirora_pk_a',
        logLevel: 'none',
        inApp: { visitors: true },
      });
      clients.push(kirora);
      kirora.setTrackingConsent(true);
    };
    tab();
    await vi.waitFor(() => expect(site.connects()).toHaveLength(1));
    tab();
    await new Promise((resolve) => setTimeout(resolve, 20));
    // One stream for the visitor while the first tab holds it.
    expect(site.connects()).toHaveLength(1);
    site.stream('visitorPending', {});
    site.endStream();
    await vi.waitFor(() => expect(site.connects()).toHaveLength(2));
  });

  it('drops stored reports after 30 days, when Kirora no longer knows their key', async () => {
    const site = inAppSite();
    const kirora = new Kirora({ clientKey: 'kirora_pk_a', logLevel: 'none' });
    clients.push(kirora);
    const { namespace } = (kirora as unknown as { api: { namespace: string } }).api;
    const report = (reportId: string, daysAgo: number) => ({
      owner: 'alice',
      report: {
        reportId,
        occurredAt: new Date(Date.now() - daysAgo * 86_400_000).toISOString(),
        messageId: 'm1',
        displayId: 'd1',
        revision: 1,
        type: 'answered',
      },
    });
    localStorage.setItem(
      `kirora:in-app-reports:${namespace}`,
      JSON.stringify([report('old', 31), report('recent', 29)]),
    );

    await kirora.identify(tokenFor('alice'));

    await vi.waitFor(() => expect(site.reports()).not.toHaveLength(0));
    expect(site.reports().map(({ reportId }) => reportId)).toEqual(['recent']);
  });

  it("stops a visitor's stream when another tab withdraws consent", async () => {
    const site = inAppSite();
    const kirora = new Kirora({
      clientKey: 'kirora_pk_a',
      logLevel: 'none',
      inApp: { visitors: true },
    });
    clients.push(kirora);
    kirora.setTrackingConsent(true);
    await vi.waitFor(() => expect(site.connects()).toHaveLength(1));
    // Another tab says no: only the shared storage changes here.
    const { namespace } = (kirora as unknown as { api: { namespace: string } }).api;
    localStorage.setItem(`kirora:tracking-consent:${namespace}`, 'refused');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      site.endStream();
      await vi.advanceTimersByTimeAsync(10_000);
    } finally {
      vi.useRealTimers();
    }
    expect(site.connects()).toHaveLength(1);
  });

  it('connects unless inApp is false, once a user is signed in, sending its details', async () => {
    const site = inAppSite();
    const off = new Kirora({ clientKey: 'kirora_pk_a', inApp: false, logLevel: 'none' });
    await off.identify(tokenFor('alice'));
    expect(site.connects()).toHaveLength(0);
    off.destroy();

    const kirora = await signedIn(site);
    expect(site.connects()[0]).toMatchObject({
      sdk: `kirora-web/${SDK_VERSION}`,
      body: {
        sdk: { platform: 'web', sdkVersion: SDK_VERSION, format: '1.0', placements: [] },
      },
    });
    expect(site.connects()[0]!.body).not.toHaveProperty('stateVersion');
    kirora.destroy();
  });

  it('confirms a message before drawing it, then reports the display and the click', async () => {
    const site = inAppSite();
    const kirora = await signedIn(site);
    site.stream('delivery', signInModal());

    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    expect(site.confirms()).toMatchObject([
      {
        path: '/in-app/messages/msg_signin/confirm',
        body: { revision: 1, streamId: 'str_1' },
      },
    ]);

    // Secure my account: open the link, then close.
    screen.drawn[0]!.handlers.activate('secure', [
      { type: 'openUrl', url: 'https://shop.example/security' },
      { type: 'dismiss' },
    ]);
    expect(screen.drawn[0]!.removed).toBe(true);
    expect(site.assign).toHaveBeenCalledWith('https://shop.example/security');
    await vi.waitFor(() =>
      expect(site.reports().map(({ type }) => type)).toEqual([
        'displayed',
        'stepViewed',
        'clicked',
      ]),
    );
    const [displayed, , clicked] = site.reports();
    expect(clicked).toMatchObject({
      messageId: 'msg_signin',
      revision: 1,
      stepId: 'main',
      componentId: 'secure',
      displayId: displayed!.displayId,
    });
    kirora.destroy();
  });

  it('tells listeners what happens; without consent, sends only what the customer entered', async () => {
    const site = inAppSite();
    const kirora = await signedIn(site, { requireTrackingConsent: true });
    const signals: unknown[] = [];
    kirora.addInAppListener((signal) => signals.push((signal as { type: string }).type));
    kirora.addInAppListener(() => {
      throw new Error('a broken listener');
    });
    site.stream('delivery', signInModal());
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));

    const { handlers } = screen.drawn[0]!;
    handlers.activate('secure', [{ type: 'track', name: 'Security Opened' }]);
    // A choice saved to the contact is their own entry, as a form submission is.
    handlers.activate('plan', [{ type: 'setAttribute', name: 'plan', value: 'pro' }]);
    handlers.close(false);
    expect(screen.drawn[0]!.removed).toBe(true);
    expect(signals).toEqual(['shown', 'clicked', 'clicked', 'dismissed']);
    await vi.waitFor(() =>
      expect(site.reports().map(({ type, componentId }) => [type, componentId])).toEqual([
        ['clicked', 'plan'],
      ]),
    );
    kirora.destroy();
  });

  it('forgets the visitor on withdrawal even when the stored reports are damaged', () => {
    const storage = () => {
      const held = new Map([
        ['kirora:in-app-reports:ns', '[{"broken'],
        ['kirora:visitor:ns', 'vt_1'],
        ['kirora:visited:ns', '1'],
        ['another', 'kept'],
      ]);
      return {
        held,
        getItem: (key: string) => held.get(key) ?? null,
        setItem: (key: string, value: string) => void held.set(key, value),
        removeItem: (key: string) => void held.delete(key),
      };
    };
    const [device, site] = [storage(), storage()];
    cleanInApp(device, site, 'ns', { tracking: false });
    expect(device.held.has('kirora:in-app-reports:ns')).toBe(false);
    expect([...site.held.keys()]).toEqual(['kirora:in-app-reports:ns', 'another']);
  });

  it('forgets displays and clicks left waiting when a page opens after a refusal', async () => {
    const site = inAppSite();
    site.reportsDown = 503;
    const first = await signedIn(site);
    site.stream('delivery', signInModal({ messageId: 'msg_before' }));
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    screen.drawn[0]!.handlers.activate('secure', [
      { type: 'track', name: 'Security Opened' },
    ]);
    await vi.waitFor(() =>
      expect(site.sent.some(({ path }) => path === '/in-app/reports')).toBe(true),
    );
    first.destroy();
    // Refused on another page, which has no in-app messages to forget.
    new Kirora({
      clientKey: 'kirora_pk_a',
      logLevel: 'none',
      inApp: false,
    }).setTrackingConsent(false);

    site.reportsDown = 0;
    const failedSends = site.sent.length;
    const next = await signedIn(site);
    next.setTrackingConsent(true);
    site.stream('delivery', signInModal({ messageId: 'msg_after' }));
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(2));
    screen.drawn[1]!.handlers.activate('secure', [
      { type: 'track', name: 'Security Opened' },
    ]);
    const sentSince = () =>
      site.sent
        .slice(failedSends)
        .filter(({ path }) => path === '/in-app/reports')
        .flatMap(({ body }) => body.reports.map(({ messageId }) => messageId));
    await vi.waitFor(() => expect(sentSince()).toContain('msg_after'));
    expect(sentSince()).not.toContain('msg_before');
    next.destroy();
  });

  it("carries out links and actions through the site's handlers, stopping at one that fails", async () => {
    const site = inAppSite();
    const handleInAppAction = vi.fn((action: { action: string }) => {
      if (action.action === 'broken') {
        throw new Error('no such screen');
      }
    });
    const handleDeepLink = vi.fn((url: string) => url === 'https://shop.example/spa');
    const kirora = await signedIn(site, {
      handleDeepLink,
      handleInAppAction,
      linkSchemes: ['mailto'],
    });
    const signals: unknown[] = [];
    kirora.addInAppListener((signal) => signals.push(signal));
    site.stream('delivery', signInModal());
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    const activate = (id: string, actions: Action[]) =>
      screen.drawn[0]!.handlers.activate(id, actions);

    // The site's router took it; a listed scheme opens; a refused or unlisted one doesn't,
    // and stops the actions after it.
    activate('a', [{ type: 'openUrl', url: 'https://shop.example/spa' }]);
    activate('b', [{ type: 'openUrl', url: 'MAILTO:help@shop.example' }]);
    activate('c', [
      { type: 'openUrl', url: 'javascript:alert(1)' },
      { type: 'performAction', action: 'chat' },
    ]);
    activate('d', [
      { type: 'openUrl', url: 'exampleapp://orders' },
      { type: 'performAction', action: 'chat' },
    ]);
    expect(site.assign.mock.calls).toEqual([['MAILTO:help@shop.example']]);
    expect(handleDeepLink.mock.calls).toEqual([
      ['https://shop.example/spa'],
      ['MAILTO:help@shop.example'],
    ]);
    expect(handleInAppAction).not.toHaveBeenCalled();

    activate('e', [
      { type: 'performAction', action: 'chat', value: 'billing' },
      { type: 'performAction', action: 'broken' },
      { type: 'dismiss' },
    ]);
    expect(handleInAppAction).toHaveBeenCalledWith({
      action: 'chat',
      value: 'billing',
      messageId: 'msg_signin',
      dispatchId: 'dsp_signin',
    });
    expect(screen.drawn[0]!.removed).toBe(false);
    expect(signals).toContainEqual({
      messageId: 'msg_signin',
      dispatchId: 'dsp_signin',
      type: 'clicked',
      componentId: 'e',
    });
    kirora.destroy();
  });

  it('shows nothing new while paused, until resumed', async () => {
    const site = inAppSite();
    const kirora = await signedIn(site, { inApp: { startPaused: true } });
    site.stream('delivery', signInModal());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(site.confirms()).toHaveLength(0);

    kirora.resumeInApp();
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    kirora.pauseInApp();
    expect(screen.drawn[0]!.removed).toBe(false);
    kirora.destroy();
  });

  it("keeps a user's saved messages when tracking, consent or a visitor's session comes before identify()", async () => {
    const site = inAppSite();
    const session = new Map<string, string>();
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => session.get(key) ?? null,
      setItem: (key: string, value: string) => session.set(key, value),
      removeItem: (key: string) => session.delete(key),
    });
    const stateKey = 'kirora:in-app-state:kirora_pk_a@api.kirora.io';
    const visitorKey = 'kirora:in-app-visitor-state:kirora_pk_a@api.kirora.io';
    const saved = JSON.stringify({
      subject: 'alice',
      stateVersion: 7,
      deliveries: [],
      inbox: { entries: [], unreadCount: 0 },
    });
    session.set(stateKey, saved);

    const kirora = new Kirora({
      clientKey: 'kirora_pk_a',
      logLevel: 'none',
      inApp: { visitors: true },
    });
    clients.push(kirora);
    kirora.track('Page opened');
    kirora.setTrackingConsent(false);
    expect(session.get(stateKey)).toBe(saved);

    // A visitor's session, on a page that signs its user in later.
    kirora.setTrackingConsent(true);
    await vi.waitFor(() => expect(site.connects()).toHaveLength(1));
    site.stream('connected', {
      streamId: 'str_1',
      serverTime: new Date().toISOString(),
      unchanged: false,
    });
    site.stream('delivery', signInModal());
    site.stream('ready', { stateVersion: 1 });
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    expect(session.get(stateKey)).toBe(saved);
    expect(session.has(visitorKey)).toBe(true);

    await kirora.identify(tokenFor('alice'));
    await vi.waitFor(() => expect(site.connects()).toHaveLength(2));
    expect(site.connects()[1]!.body).toMatchObject({ stateVersion: 7 });
    // Nothing a visitor saved stays once consent goes.
    kirora.setTrackingConsent(false);
    expect(session.has(visitorKey)).toBe(false);
  });

  it('cleans in-app storage at sign-out and when consent goes, with in-app off or its code not loaded', async () => {
    inAppSite();
    const session = new Map<string, string>();
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => session.get(key) ?? null,
      setItem: (key: string, value: string) => session.set(key, value),
      removeItem: (key: string) => session.delete(key),
    });
    const namespace = 'kirora_pk_a@api.kirora.io';
    const reportsKey = `kirora:in-app-reports:${namespace}`;
    const stateKey = `kirora:in-app-state:${namespace}`;
    const closedKey = `kirora:in-app-closed:${namespace}`;
    const stored = (owner: string, type: string, own = false) => ({
      owner,
      report: {
        reportId: `${owner} ${type}`,
        occurredAt: new Date().toISOString(),
        messageId: 'm1',
        revision: 1,
        type,
      },
      ...(own && { own: true }),
    });
    const seed = () => {
      localStorage.setItem(
        reportsKey,
        JSON.stringify([
          stored('alice', 'displayed'),
          stored('alice', 'answered'),
          stored('bob', 'dismissed'),
          stored('bob', 'clicked', true),
          stored('visitor:v1', 'completed'),
        ]),
      );
      session.set(stateKey, JSON.stringify({ subject: 'alice' }));
      localStorage.setItem(closedKey, '{"m1":1}');
    };
    const left = () =>
      (
        JSON.parse(localStorage.getItem(reportsKey) ?? '[]') as {
          report: { reportId: string };
        }[]
      ).map(({ report }) => report.reportId);

    // In-app off: only what the customer entered, still to be sent, stays.
    seed();
    const off = new Kirora({ clientKey: 'kirora_pk_a', logLevel: 'none', inApp: false });
    clients.push(off);
    expect(left()).toEqual(['alice answered', 'bob clicked', 'visitor:v1 completed']);
    expect(session.has(stateKey)).toBe(false);
    expect(localStorage.getItem(closedKey)).toBeNull();
    // Signing out, in-app still off: the user's own go too.
    await off.identify(tokenFor('bob'));
    await off.logout();
    expect(left()).toEqual(['alice answered', 'visitor:v1 completed']);
    off.destroy();

    // In-app on, its code not loaded as nobody has signed in yet.
    seed();
    const on = new Kirora({ clientKey: 'kirora_pk_a', logLevel: 'none' });
    clients.push(on);
    on.setTrackingConsent(false);
    expect(left()).toEqual(['alice answered', 'bob clicked']);
    // After a reload, logout() before identify(): whoever it was, their in-app data goes.
    seed();
    await on.logout();
    expect(left()).toEqual(['visitor:v1 completed']);
    expect(session.has(stateKey)).toBe(false);
    // Someone else signing in and out goes with what an earlier user left in this tab.
    seed();
    (on as unknown as { inApp: { load(): void } }).inApp.load = () => undefined;
    await on.identify(tokenFor('bob'));
    await on.logout();
    expect(session.has(stateKey)).toBe(false);
    // Reports that can't be read go whole, with the closed messages beside them.
    localStorage.setItem(reportsKey, '{not json');
    localStorage.setItem(closedKey, '{"m1":1}');
    await on.logout();
    expect(localStorage.getItem(reportsKey)).toBeNull();
    expect(localStorage.getItem(closedKey)).toBeNull();
  });

  it('stops for the browser session when the workspace has in-app messages off', async () => {
    const site = inAppSite();
    const session = new Map<string, string>();
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => session.get(key) ?? null,
      setItem: (key: string, value: string) => session.set(key, value),
      removeItem: (key: string) => session.delete(key),
    });
    site.connectStatuses = [
      Response.json({ error: { code: 'IN_APP_DISABLED' } }, { status: 403 }),
    ];
    const kirora = new Kirora({ clientKey: 'kirora_pk_a', logLevel: 'none' });
    clients.push(kirora);
    await kirora.identify(tokenFor('alice'));
    await vi.waitFor(() => expect(site.connects()).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(site.connects()).toHaveLength(1);

    // A new page in the same session doesn't connect.
    kirora.destroy();
    const next = new Kirora({ clientKey: 'kirora_pk_a', logLevel: 'none' });
    clients.push(next);
    await next.identify(tokenFor('alice'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(site.connects()).toHaveLength(1);
  });

  it("connects again after a refusal that isn't Kirora's, such as a Wi-Fi sign-in page's", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const site = inAppSite();
      const page = (status: number) => new Response('<p>Sign in</p>', { status });
      site.connectStatuses = [page(400), page(403)];
      const kirora = new Kirora({ clientKey: 'kirora_pk_a', logLevel: 'none' });
      clients.push(kirora);
      await kirora.identify(tokenFor('alice'));
      await vi.waitFor(() => expect(site.connects()).toHaveLength(1));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(site.connects()).toHaveLength(3);
      kirora.destroy();

      // Nor does it turn visitors off.
      site.held.set('/visitors', Promise.resolve(page(403)));
      const visitor = visitorSite();
      clients.push(visitor);
      visitor.setTrackingConsent(true);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(site.connects()).toHaveLength(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives Kirora 3 seconds to confirm, not counting the app's time to give a new token", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const site = inAppSite();
      let asked = 0;
      const kirora = new Kirora({
        clientKey: 'kirora_pk_a',
        logLevel: 'none',
        fetchUserToken: () => {
          asked++;
          return asked === 1
            ? Promise.resolve(tokenFor('alice'))
            : new Promise((resolve) =>
                setTimeout(() => resolve(tokenFor('alice', 'fresh')), 5_000),
              );
        },
      });
      clients.push(kirora);
      await kirora.identify();
      await vi.waitFor(() => expect(site.connects()).toHaveLength(1));
      site.stream('connected', {
        streamId: 'str_1',
        serverTime: new Date().toISOString(),
        unchanged: false,
      });
      const { confirm } = site;
      site.confirm = () => {
        site.confirm = confirm;
        return new Response(null, { status: 401 });
      };
      site.stream('delivery', signInModal());
      // Refused, asked again with the new token 5 seconds later, and drawn on that answer.
      await vi.waitFor(() => expect(screen.drawn).toHaveLength(1), 9_000);
      expect(site.confirms()).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('moves between steps, reporting each, and ignores taps just after a change', async () => {
    const site = inAppSite();
    const kirora = await signedIn(site);
    site.stream('delivery', twoSteps());
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    const shown = screen.drawn[0]!;
    const goToStep = (twoSteps().steps[0]!.root.children[1] as { actions: Action[] })
      .actions;

    // No answer to q: the default step.
    shown.handlers.activate('next', goToStep);
    // Too soon after the change: ignored.
    shown.handlers.activate('back', [{ type: 'back' }]);
    await new Promise((resolve) => setTimeout(resolve, 320));
    shown.handlers.activate('back', [{ type: 'back' }]);
    expect(shown.steps).toEqual(['second', 'first']);
    await vi.waitFor(() =>
      expect(
        site
          .reports()
          .filter(({ type }) => type === 'stepViewed' || type === 'clicked')
          .map(({ type, stepId }) => `${String(type)} ${String(stepId)}`),
      ).toEqual([
        'stepViewed first',
        'clicked first',
        'stepViewed second',
        'clicked second',
        'stepViewed first',
      ]),
    );
    kirora.destroy();
  });

  it('ignores taps for 300 ms after a message opens, but not what custom HTML does by itself', async () => {
    const site = inAppSite();
    const kirora = await signedIn(site, { allowCustomHtml: true });
    site.stream('delivery', survey());
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    const { handlers, steps } = screen.drawn[0]!;
    const next: Action[] = [{ type: 'goToStep', stepId: 'rate' }];
    const tracked = { type: 'track', name: 'Page Loaded' };

    handlers.shown();
    expect(handlers.isOpening()).toBe(true);
    handlers.entered('email', 'a@shop.example');
    // Said to be ignored, so that a copy button shows no tick.
    expect(handlers.activate('next', next)).toBe(false);
    handlers.submit();
    // More than the 10 events a display may track: ignored taps use none of them up.
    for (let tap = 0; tap < 12; tap++) {
      handlers.htmlAction('html', tracked, true);
    }
    await aMoment();
    expect(steps).toEqual([]);
    expect(site.reports()).toEqual([]);
    // What was entered stays, and an event custom HTML sends as it loads isn't lost.
    expect(handlers.entry('email')).toBe('a@shop.example');
    handlers.htmlAction('html', tracked, false);
    await kirora.flush();
    expect(
      site.sent
        .filter(({ path }) => path === '/events/batch')
        .flatMap(({ body }) => body.events as { name: string }[])
        .filter(({ name }) => name === 'Page Loaded'),
    ).toHaveLength(1);

    await stepSettled();
    expect(handlers.isOpening()).toBe(false);
    expect(handlers.activate('next', next)).toBe(true);
    expect(steps).toEqual(['rate']);
    kirora.destroy();
  });

  it('sends the answers when a one-tap choice is made, and copies text', async () => {
    const site = inAppSite();
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal('navigator', { onLine: true, clipboard: { writeText } });
    const kirora = await signedIn(site);
    site.stream('delivery', survey());
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    const { handlers } = screen.drawn[0]!;
    handlers.activate('copy-code', [{ type: 'copyText', text: 'WELCOME20' }]);
    expect(writeText).toHaveBeenCalledWith('WELCOME20');
    handlers.entered('email', 'a@shop.example');
    handlers.activate('next', [{ type: 'goToStep', stepId: 'rate' }]);
    // A second tap meant for the step before sends nothing.
    handlers.submit();
    await stepSettled();
    expect(screen.drawn[0]!.removed).toBe(false);
    handlers.entered('rating', [3]);
    handlers.submit();
    await vi.waitFor(() =>
      expect(site.reports().find(({ type }) => type === 'completed')).toMatchObject({
        answers: { email: 'a@shop.example', copy: false, rating: 3 },
      }),
    );
    kirora.destroy();
  });

  it.each([
    ['no step follows', [{ type: 'submit' }]],
    ['the button then closes it', [{ type: 'submit' }, { type: 'dismiss' }]],
    [
      'the button then shows another message',
      [{ type: 'submit' }, { type: 'showMessage', componentId: 'other' }],
    ],
  ])('reports a survey closed as completed when %s', async (_, actions) => {
    const site = inAppSite();
    const kirora = await signedIn(site);
    site.stream('delivery', survey());
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    const { handlers } = screen.drawn[0]!;
    handlers.entered('email', 'a@shop.example');
    handlers.activate('next', [{ type: 'goToStep', stepId: 'rate' }]);
    await stepSettled();
    handlers.activate('send', actions as never);
    await vi.waitFor(() =>
      expect(
        site
          .reports()
          .filter(
            ({ type, componentId }) =>
              componentId === 'send' || type === 'completed' || type === 'dismissed',
          )
          .map(({ type, reason }) => [type, reason]),
      ).toEqual([
        ['clicked', undefined],
        ['completed', undefined],
        ['dismissed', 'completed'],
      ]),
    );
    expect(screen.drawn[0]!.removed).toBe(true);
    kirora.destroy();
  });

  it('closes an answered survey for Kirora without tracking consent too', async () => {
    const site = inAppSite();
    const kirora = await signedIn(site, { requireTrackingConsent: true });
    site.stream('delivery', survey());
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    const { handlers } = screen.drawn[0]!;
    handlers.entered('email', 'a@shop.example');
    handlers.activate('next', [{ type: 'goToStep', stepId: 'rate' }]);
    await stepSettled();
    handlers.activate('send', [{ type: 'submit' }]);
    await vi.waitFor(() =>
      expect(site.reports().map(({ type, reason }) => [type, reason])).toEqual([
        ['answered', undefined],
        ['completed', undefined],
        ['dismissed', 'completed'],
      ]),
    );
    kirora.destroy();
  });

  it("doesn't pass through the next step when a submit shows another message", async () => {
    const site = inAppSite();
    const kirora = await signedIn(site);
    site.stream('delivery', survey());
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    const { handlers } = screen.drawn[0]!;
    handlers.entered('email', 'a@shop.example');
    handlers.activate('next', [
      { type: 'submit' },
      { type: 'showMessage', componentId: 'other' },
    ] as never);
    await vi.waitFor(() =>
      expect(site.reports().map(({ type }) => type)).toContain('dismissed'),
    );
    expect(
      site
        .reports()
        .filter(({ type }) => type === 'stepViewed')
        .map(({ stepId }) => stepId),
    ).toEqual(['ask']);
    kirora.destroy();
  });

  it('reports only the click when an answer is missing', async () => {
    const site = inAppSite();
    const kirora = await signedIn(site);
    site.stream('delivery', survey());
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    // The email is required.
    screen.drawn[0]!.handlers.activate('send', [{ type: 'submit' }, { type: 'dismiss' }]);
    await vi.waitFor(() =>
      expect(site.reports().map(({ type }) => type)).toContain('clicked'),
    );
    await stepSettled();
    const types = site.reports().map(({ type }) => type);
    expect(types).not.toContain('completed');
    expect(types).not.toContain('dismissed');
    expect(screen.drawn[0]!.removed).toBe(false);
    kirora.destroy();
  });

  it('reports a message seen before a choice chosen at once submits it', async () => {
    const site = inAppSite();
    const kirora = await signedIn(site);
    const delivery = signInModal();
    delivery.steps[0]!.root.children.push({
      type: 'choicePicker',
      questionId: 'score',
      label: 'Score',
      displayStyle: 'scale',
      submitOnChoose: true,
      options: [0, 1, 2].map((value) => ({ value, label: String(value) })),
    } as never);
    site.stream('delivery', delivery);
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    // Well within the second a display takes to count.
    const { handlers } = screen.drawn[0]!;
    handlers.entered('score', [2]);
    handlers.submit();
    await vi.waitFor(() =>
      expect(site.reports().map(({ type }) => type)).toEqual(
        expect.arrayContaining(['displayed', 'completed']),
      ),
    );
    const types = site.reports().map(({ type }) => type);
    expect(types.indexOf('displayed')).toBeLessThan(types.indexOf('completed'));
    kirora.destroy();
  });

  it("submits on to the step's next, unless its button goes elsewhere", async () => {
    const site = inAppSite();
    const kirora = await signedIn(site);
    const skipping = (messageId: string) => {
      const delivery = twoSteps({ messageId });
      (delivery.steps[0] as { next?: string }).next = 'last';
      return delivery;
    };
    site.stream('delivery', skipping('msg_one'));
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    const first = screen.drawn[0]!;
    first.handlers.activate('next', [{ type: 'submit' }]);
    expect(first.steps).toEqual(['last']);
    first.handlers.close(false);

    site.stream('delivery', skipping('msg_two'));
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(2));
    const second = screen.drawn[1]!;
    second.handlers.activate('next', [
      { type: 'submit' },
      { type: 'goToStep', stepId: 'second' },
    ]);
    expect(second.steps).toEqual(['second']);
    kirora.destroy();
  });

  it('completes at the submit after which nothing more is asked', async () => {
    const site = inAppSite();
    const kirora = await signedIn(site);
    site.stream('delivery', survey());
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    const { handlers } = screen.drawn[0]!;
    handlers.entered('email', 'a@shop.example');
    // The next step asks for a rating: only this step's answers go.
    handlers.activate('next', [{ type: 'submit' }]);
    handlers.entered('rating', [3]);
    // A tap just after a step changes is taken as meant for the step before.
    await new Promise((resolve) => setTimeout(resolve, 320));
    handlers.activate('send', [{ type: 'submit' }]);
    await vi.waitFor(() =>
      expect(
        site
          .reports()
          .filter(({ type }) => type === 'answered' || type === 'completed')
          .map(({ type, answers }) => ({ type, answers })),
      ).toEqual([
        { type: 'answered', answers: { email: 'a@shop.example', copy: false } },
        {
          type: 'completed',
          answers: { email: 'a@shop.example', copy: false, rating: 3 },
        },
      ]),
    );
    kirora.destroy();
  });

  it('snoozes until the time it asks for, then asks Kirora again', async () => {
    const site = inAppSite();
    const kirora = await signedIn(site);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      site.stream(
        'delivery',
        signInModal({ expiresAt: new Date(Date.now() + 86_400_000).toISOString() }),
      );
      await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
      screen.drawn[0]!.handlers.activate('later', [
        { type: 'snooze', ms: 3_600_000 },
      ] as never);
      expect(screen.drawn[0]!.removed).toBe(true);
      await vi.waitFor(() =>
        expect(
          site
            .reports()
            .map(({ type, reason, componentId }) => [type, reason, componentId]),
        ).toEqual(
          expect.arrayContaining([
            ['clicked', undefined, 'later'],
            ['dismissed', 'snoozed', undefined],
          ]),
        ),
      );
      // Held, not closed: not asked for again before the hour is up, then asked.
      await vi.advanceTimersByTimeAsync(59 * 60_000);
      expect(site.confirms()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      await vi.waitFor(() => expect(screen.drawn).toHaveLength(2));
    } finally {
      vi.useRealTimers();
    }
    kirora.destroy();
  });

  it('completes with the answers so far on a complete action, without closing', async () => {
    const site = inAppSite();
    const kirora = await signedIn(site);
    site.stream('delivery', survey());
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    const { handlers } = screen.drawn[0]!;
    handlers.entered('email', 'a@shop.example');
    handlers.activate('done', [{ type: 'complete' }] as never);
    handlers.activate('done', [{ type: 'complete' }] as never);
    expect(screen.drawn[0]!.removed).toBe(false);
    await vi.waitFor(() =>
      expect(
        site
          .reports()
          .filter(({ type }) => type === 'completed')
          .map(({ answers }) => answers),
      ).toEqual([{ email: 'a@shop.example', copy: false }]),
    );
    kirora.destroy();
  });

  it("shows the message a button asks for in this one's place, as Kirora confirmed it", async () => {
    const site = inAppSite();
    const kirora = await signedIn(site);
    site.stream('delivery', signInModal());
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    const next = signInModal({ messageId: 'msg_next' });
    site.held.set(
      '/in-app/messages/msg_signin/follow-on',
      Promise.resolve(
        Response.json({
          data: {
            decision: 'show',
            delivery: next,
            serverTime: new Date().toISOString(),
          },
        }),
      ),
    );
    screen.drawn[0]!.handlers.activate('more', [{ type: 'showMessage' }] as never);
    expect(screen.drawn[0]!.removed).toBe(true);
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(2));
    expect(screen.drawn[1]!.messageId).toBe('msg_next');
    expect(site.sent.find(({ path }) => path.endsWith('/follow-on'))?.body).toEqual({
      componentId: 'more',
      streamId: 'str_1',
    });
    // Already confirmed; and the first closed by the click, not dismissed.
    expect(site.confirms()).toHaveLength(1);
    expect(site.reports().map(({ type }) => type)).not.toContain('dismissed');
    kirora.destroy();
  });

  it('shows a campaign on demand from a link, wherever its page rules point', async () => {
    const site = inAppSite();
    location.search = '?kirora_message=cmp_1&tab=2';
    const replaceState = vi.fn();
    vi.stubGlobal('history', { pushState: () => undefined, replaceState });
    site.held.set(
      '/in-app/show',
      Promise.resolve(
        Response.json({
          data: {
            decision: 'show',
            delivery: signInModal({
              pageRules: { include: [{ platform: 'web', value: '/help' }] },
            }),
            serverTime: new Date().toISOString(),
          },
        }),
      ),
    );
    const kirora = await signedIn(site);
    // Taken out of the address at once, so a reload doesn't show it again.
    expect(replaceState).toHaveBeenCalledWith(
      undefined,
      '',
      'https://shop.example/?tab=2',
    );
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    expect(site.sent.find(({ path }) => path === '/in-app/show')?.body).toEqual({
      campaignId: 'cmp_1',
      streamId: 'str_1',
    });
    expect(site.confirms()).toHaveLength(0);
    kirora.destroy();
  });

  it('lets a message waiting for another page go ahead when the customer asks for it', async () => {
    const site = inAppSite();
    const onHelp = signInModal({
      pageRules: { include: [{ platform: 'web', value: '/help' }] },
    });
    const kirora = await signedIn(site);
    // Sent by Kirora for another page: it waits.
    site.stream('delivery', onHelp);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.drawn).toHaveLength(0);
    // Asked for: the same revision goes ahead of its page rules.
    site.held.set(
      '/in-app/show',
      Promise.resolve(
        Response.json({
          data: {
            decision: 'show',
            delivery: onHelp,
            serverTime: new Date().toISOString(),
          },
        }),
      ),
    );
    await kirora.showMessage('cmp_1');
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    kirora.destroy();
  });

  it('shows a closed message again when the customer asks for it again', async () => {
    // The close hasn't reached Kirora (or tracking was refused): it answers with the same message.
    const site = inAppSite();
    const answer = () =>
      Promise.resolve(
        Response.json({
          data: {
            decision: 'show',
            delivery: signInModal(),
            serverTime: new Date().toISOString(),
          },
        }),
      );
    const kirora = await signedIn(site);
    site.held.set('/in-app/show', answer());
    await kirora.showMessage('cmp_1');
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    // Asked again while it's on screen: not drawn a second time.
    site.held.set('/in-app/show', answer());
    await kirora.showMessage('cmp_1');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.drawn).toHaveLength(1);
    screen.drawn[0]!.handlers.close(false);
    site.held.set('/in-app/show', answer());
    await kirora.showMessage('cmp_1');
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(2));
    kirora.destroy();
  });

  it('keeps a call to showMessage() made before sign-in, and rejects with its error', async () => {
    const site = inAppSite();
    site.held.set(
      '/in-app/show',
      Promise.resolve(Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 })),
    );
    const kirora = new Kirora({ clientKey: 'kirora_pk_a', logLevel: 'none' });
    clients.push(kirora);
    const shown = kirora.showMessage('cmp_1');
    const settled = vi.fn();
    shown.then(settled, settled);
    await kirora.identify(tokenFor('alice'));
    await vi.waitFor(() => expect(site.connects()).toHaveLength(1));
    site.stream('connected', { streamId: 'str_1', serverTime: new Date().toISOString() });
    await expect(shown).rejects.toThrow();
    // Paused: nothing is asked for, then or later.
    kirora.pauseInApp();
    await kirora.showMessage('cmp_2');
    kirora.resumeInApp();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(site.sent.filter(({ path }) => path === '/in-app/show')).toHaveLength(1);
    kirora.destroy();
  });

  it('asks showMessage() as the user that the sign-ins before it leave signed in', async () => {
    const site = inAppSite();
    const shows = () => site.sent.filter(({ path }) => path === '/in-app/show');
    let giveToken: (token: string) => void = () => undefined;
    const kirora = await signedIn(site, {
      fetchUserToken: () => new Promise<string>((resolve) => (giveToken = resolve)),
    });

    // Signed in as Alice, then Bob, at once: asked once, as Bob, on Bob's stream.
    void kirora.identify(tokenFor('bob'));
    const asBob = kirora.showMessage('cmp_1');
    await vi.waitFor(() => expect(site.connects()).toHaveLength(2));
    site.stream('connected', {
      streamId: 'str_bob',
      serverTime: new Date().toISOString(),
    });
    await asBob;
    expect(shows()).toHaveLength(1);
    expect(shows()[0]).toMatchObject({
      authorization: `Bearer ${tokenFor('bob')}`,
      body: { campaignId: 'cmp_1', streamId: 'str_bob' },
    });

    // A sign-in still fetching its token: asked for nobody before it's done.
    const signingIn = kirora.identify();
    const asCarol = kirora.showMessage('cmp_2');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(shows()).toHaveLength(1);
    giveToken(tokenFor('carol'));
    await signingIn;
    await vi.waitFor(() => expect(site.connects()).toHaveLength(3));
    site.stream('connected', {
      streamId: 'str_carol',
      serverTime: new Date().toISOString(),
    });
    await asCarol;
    expect(shows()).toHaveLength(2);
    expect(shows()[1]).toMatchObject({
      authorization: `Bearer ${tokenFor('carol')}`,
      body: { streamId: 'str_carol' },
    });

    // Signed out first: nothing is asked as Carol.
    void kirora.logout();
    const afterLogout = kirora.showMessage('cmp_3');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(shows()).toHaveLength(2);
    kirora.destroy();
    await afterLogout;
  });

  it('gives up on showMessage() quietly when no stream connects within 10 seconds', async () => {
    const site = inAppSite();
    const shows = () => site.sent.filter(({ path }) => path === '/in-app/show');
    const kirora = new Kirora({ clientKey: 'kirora_pk_a', logLevel: 'none' });
    clients.push(kirora);
    await kirora.identify(tokenFor('alice'));
    await vi.waitFor(() => expect(site.connects()).toHaveLength(1));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const shown = kirora.showMessage('cmp_1');
      const settled = vi.fn();
      shown.then(settled, settled);
      await vi.advanceTimersByTimeAsync(9_000);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(settled).toHaveBeenCalledWith(undefined);
    } finally {
      vi.useRealTimers();
    }
    // Connected too late: still nothing asked.
    site.stream('connected', { streamId: 'str_1', serverTime: new Date().toISOString() });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(shows()).toHaveLength(0);
    kirora.destroy();
  });

  it('drops a showMessage() call made while paused, before the in-app code arrives', async () => {
    const site = inAppSite();
    const kirora = new Kirora({
      clientKey: 'kirora_pk_a',
      logLevel: 'none',
      inApp: { startPaused: true },
    });
    clients.push(kirora);
    await expect(kirora.showMessage('cmp_1')).resolves.toBeUndefined();
    // Resumed before the code arrives: the call made while paused stays dropped.
    kirora.resumeInApp();
    await kirora.identify(tokenFor('alice'));
    await vi.waitFor(() => expect(site.connects()).toHaveLength(1));
    site.stream('connected', { streamId: 'str_1', serverTime: new Date().toISOString() });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(site.sent.filter(({ path }) => path === '/in-app/show')).toHaveLength(0);
    kirora.destroy();
  });

  it('gives up on showMessage() when in-app turns out to be off', async () => {
    const site = inAppSite();
    site.connectStatuses = [
      Response.json({ error: { code: 'IN_APP_DISABLED' } }, { status: 403 }),
    ];
    const kirora = new Kirora({ clientKey: 'kirora_pk_a', logLevel: 'none' });
    clients.push(kirora);
    await kirora.identify(tokenFor('alice'));
    const shown = kirora.showMessage('cmp_1');
    await expect(shown).resolves.toBeUndefined();
    expect(site.sent.filter(({ path }) => path === '/in-app/show')).toHaveLength(0);
    kirora.destroy();
  });

  it('still shows a message shown on demand wherever the page is, after a reload', async () => {
    const site = inAppSite();
    const session = new Map<string, string>();
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => session.get(key) ?? null,
      setItem: (key: string, value: string) => session.set(key, value),
      removeItem: (key: string) => session.delete(key),
    });
    const onHelp = signInModal({
      pageRules: { include: [{ platform: 'web', value: '/help' }] },
    });
    const answer = () =>
      site.held.set(
        '/in-app/show',
        Promise.resolve(
          Response.json({
            data: {
              decision: 'show',
              delivery: onHelp,
              serverTime: new Date().toISOString(),
            },
          }),
        ),
      );
    answer();
    const first = await signedIn(site);
    await first.showMessage('cmp_1');
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    first.destroy();
    // The page loads again: the message comes back from this tab's storage.
    const again = await signedIn(site);
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(2));
    again.destroy();
  });

  it("waits for a step's own page, then goes on from that step", async () => {
    const site = inAppSite();
    const kirora = await signedIn(site);
    const delivery = twoSteps();
    delivery.steps[1] = {
      ...delivery.steps[1]!,
      pageRules: { include: [{ platform: 'web', value: '/checkout' }] },
    } as never;
    site.stream('delivery', delivery);
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    screen.drawn[0]!.handlers.activate(
      'next',
      delivery.steps[0]!.root.children[1]!.actions as never,
    );
    // Not on its page: off screen, waiting.
    expect(screen.drawn[0]!.removed).toBe(true);
    location.pathname = '/checkout';
    kirora.resumeInApp();
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(2));
    await vi.waitFor(() =>
      expect(
        site
          .reports()
          .filter(({ type }) => type === 'stepViewed')
          .map(({ stepId }) => stepId),
      ).toEqual(['first', 'second']),
    );
    // The same display going on.
    const displays = site
      .reports()
      .filter(({ type }) => type === 'stepViewed')
      .map(({ displayId }) => displayId);
    expect(displays[0]).toBe(displays[1]);
    kirora.destroy();
  });

  it('comes back after a snooze on the step it was snoozed on, when steps have pages of their own', async () => {
    const site = inAppSite();
    const kirora = await signedIn(site);
    const delivery = twoSteps();
    delivery.steps[1] = {
      ...delivery.steps[1]!,
      pageRules: { include: [{ platform: 'web', value: '/checkout' }] },
    } as never;
    // Still current once the snooze is over.
    delivery.expiresAt = new Date(Date.now() + 86_400_000).toISOString();
    location.pathname = '/checkout';
    site.stream('delivery', delivery);
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    screen.drawn[0]!.handlers.activate(
      'next',
      delivery.steps[0]!.root.children[1]!.actions as never,
    );
    await vi.waitFor(() =>
      expect(site.reports().filter(({ type }) => type === 'stepViewed')).toHaveLength(2),
    );
    // Snoozed for an hour on the second step, once taps count there.
    await new Promise((resolve) => setTimeout(resolve, 400));
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    try {
      screen.drawn[0]!.handlers.activate('later', [{ type: 'snooze', ms: 3_600_000 }]);
      expect(screen.drawn[0]!.removed).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 20));
      vi.setSystemTime(Date.now() + 3_600_001);
      history.pushState(null, '', '/checkout');
      await vi.waitFor(() => expect(screen.drawn).toHaveLength(2));
      await vi.waitFor(() =>
        expect(
          site
            .reports()
            .filter(({ type }) => type === 'stepViewed')
            .map(({ stepId }) => stepId),
        ).toEqual(['first', 'second', 'second']),
      );
    } finally {
      vi.useRealTimers();
      location.pathname = '/';
      kirora.destroy();
    }
  });

  it('keeps the answers of earlier steps when it goes on on another page', async () => {
    const site = inAppSite();
    const kirora = await signedIn(site);
    const delivery = survey();
    delivery.steps[1] = {
      ...delivery.steps[1]!,
      pageRules: { include: [{ platform: 'web', value: '/checkout' }] },
    } as never;
    site.stream('delivery', delivery);
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    screen.drawn[0]!.handlers.entered('email', 'a@shop.example');
    screen.drawn[0]!.handlers.activate('next', [
      { type: 'goToStep', stepId: 'rate' },
    ] as never);
    expect(screen.drawn[0]!.removed).toBe(true);
    location.pathname = '/checkout';
    kirora.resumeInApp();
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(2));
    await new Promise((resolve) => setTimeout(resolve, 320));
    // What was entered on the page before still counts: a tap outside doesn't lose it.
    screen.drawn[1]!.handlers.close(true);
    expect(screen.drawn[1]!.removed).toBe(false);
    screen.drawn[1]!.handlers.entered('rating', [3]);
    screen.drawn[1]!.handlers.activate('send', [{ type: 'submit' }] as never);
    await vi.waitFor(() =>
      expect(site.reports().find(({ type }) => type === 'completed')?.answers).toEqual({
        email: 'a@shop.example',
        copy: false,
        rating: 3,
      }),
    );
    kirora.destroy();
  });

  it('goes on from a step kept for its own page in a new revision, if it still has the steps', async () => {
    const site = inAppSite();
    const kirora = await signedIn(site);
    const [ask, rate] = survey().steps as [{ root: { children: object[] } }, object];
    const onCheckout = {
      ...rate,
      pageRules: { include: [{ platform: 'web', value: '/checkout' }] },
    };
    // Left waiting for its second step's page, with an email entered; then revised.
    const reviseWhileWaiting = async (messageId: string, steps: object[]) => {
      const drawn = screen.drawn.length;
      location.pathname = '/';
      const delivery = { ...survey(), messageId, steps: [ask, onCheckout] };
      site.stream('delivery', delivery);
      await vi.waitFor(() => expect(screen.drawn).toHaveLength(drawn + 1));
      const { handlers } = screen.drawn[drawn]!;
      handlers.entered('email', 'a@shop.example');
      handlers.activate('next', [{ type: 'goToStep', stepId: 'rate' }]);
      site.stream('delivery', { ...delivery, revision: 2, steps });
      await new Promise((resolve) => setTimeout(resolve, 20));
      location.pathname = '/checkout';
      kirora.resumeInApp();
      await vi.waitFor(() => expect(screen.drawn).toHaveLength(drawn + 2));
      await stepSettled();
      return screen.drawn[drawn + 1]!.handlers;
    };

    // The email question is gone: the step goes on without its answer, confirmed again.
    const asksLess = {
      ...ask,
      root: { ...ask.root, children: ask.root.children.slice(1) },
    };
    let handlers = await reviseWhileWaiting('msg_less', [asksLess, onCheckout]);
    expect(site.confirms()).toHaveLength(2);
    expect(handlers.entry('email')).toBeUndefined();
    handlers.entered('rating', [3]);
    handlers.activate('send', [{ type: 'submit' }]);
    const completed = (id: string) =>
      site
        .reports()
        .find(({ type, messageId }) => type === 'completed' && messageId === id);
    await vi.waitFor(() =>
      expect(completed('msg_less')?.answers).toEqual({ copy: false, rating: 3 }),
    );

    // The step it waited for is gone: it starts again, without the old answers.
    const only = {
      ...ask,
      root: { ...ask.root, children: ask.root.children.slice(0, 2) },
    };
    handlers = await reviseWhileWaiting('msg_gone', [only]);
    expect(site.confirms()).toHaveLength(4);
    expect(handlers.entry('email')).toBeUndefined();
    handlers.entered('email', 'b@shop.example');
    handlers.activate('send', [{ type: 'submit' }]);
    await vi.waitFor(() =>
      expect(completed('msg_gone')?.answers).toEqual({
        email: 'b@shop.example',
        copy: false,
      }),
    );
    kirora.destroy();
  });

  it('gives a tour taken back to its first step 5 seconds for its element too', async () => {
    const site = inAppSite();
    let searchHere = true;
    const elements: Record<string, object> = { search: {}, pay: {} };
    vi.stubGlobal('document', {
      ...document,
      querySelector: (selector: string) => {
        const name = /data-kirora-element="(\w+)"/.exec(selector)?.[1];
        return name && (name !== 'search' || searchHere)
          ? (elements[name] ?? null)
          : null;
      },
    });
    const kirora = await signedIn(site);
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    });
    try {
      site.stream(
        'delivery',
        signInModal({
          display: { mode: 'tooltip', elementId: 'search' },
          steps: [
            { id: 'one', root: { type: 'text', text: 'Search here' } },
            {
              id: 'two',
              root: { type: 'text', text: 'Pay here' },
              target: { elementId: 'pay' },
              pageRules: { include: [{ platform: 'web', value: '/checkout' }] },
            },
          ],
        }),
      );
      await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
      screen.drawn[0]!.handlers.activate('next', [
        { type: 'goToStep', stepId: 'two' },
      ] as never);
      location.pathname = '/checkout';
      kirora.resumeInApp();
      await vi.waitFor(() => expect(screen.drawn).toHaveLength(2));
      await vi.advanceTimersByTimeAsync(400);
      screen.drawn[1]!.handlers.activate('back', [{ type: 'back' }] as never);
      await vi.advanceTimersByTimeAsync(400);
      // Back on its first step, then on a page without that step's element.
      location.pathname = '/orders';
      searchHere = false;
      kirora.resumeInApp();
      await vi.advanceTimersByTimeAsync(6_000);
      await vi.waitFor(() =>
        expect(site.reports().find(({ type }) => type === 'failed')).toMatchObject({
          reason: 'elementMissing',
          stepId: 'one',
        }),
      );
    } finally {
      vi.useRealTimers();
    }
    kirora.destroy();
  });

  it('ignores typing while a tour waits for its next element', async () => {
    const site = inAppSite();
    let payHere = false;
    vi.stubGlobal('document', {
      ...document,
      querySelector: (selector: string) =>
        selector.includes('"search"') || (payHere && selector.includes('"pay"'))
          ? {}
          : null,
    });
    const kirora = await signedIn(site);
    site.stream(
      'delivery',
      signInModal({
        display: { mode: 'tooltip', elementId: 'search' },
        steps: [
          {
            id: 'one',
            root: {
              type: 'textField',
              questionId: 'name',
              label: 'Name',
              inputType: 'text',
            },
          },
          {
            id: 'two',
            root: { type: 'text', text: 'Pay here' },
            target: { elementId: 'pay' },
          },
        ],
      }),
    );
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    await stepSettled();
    const { handlers } = screen.drawn[0]!;
    handlers.entered('name', 'Ada');
    handlers.activate('next', [{ type: 'goToStep', stepId: 'two' }]);
    handlers.entered('name', 'Typed too late');
    handlers.keep('tabs', [1]);
    expect([handlers.entry('name'), handlers.entry('tabs')]).toEqual(['Ada', undefined]);
    payHere = true;
    await vi.waitFor(() =>
      expect(site.reports().filter(({ type }) => type === 'stepViewed')).toHaveLength(2),
    );
    // Typing counts again once the step shows.
    handlers.entered('name', 'Grace');
    expect(handlers.entry('name')).toBe('Grace');
    kirora.destroy();
  });

  /** A tour from `search` to `pay`, whose own page is /checkout; `here` are on the page. */
  function tour(here: Set<string>) {
    vi.stubGlobal('document', {
      ...document,
      querySelector: (selector: string) =>
        [...here].some((name) => selector.includes(`"${name}"`)) ? {} : null,
    });
    return signInModal({
      display: { mode: 'tooltip', elementId: 'search' },
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      steps: [
        {
          id: 'one',
          root: {
            type: 'textField',
            questionId: 'name',
            label: 'Name',
            inputType: 'text',
          },
        },
        {
          id: 'two',
          root: { type: 'text', text: 'Pay here' },
          target: { elementId: 'pay' },
          pageRules: { include: [{ platform: 'web', value: '/checkout' }] },
        },
      ],
    });
  }

  it("reports a step's answers once when a tour closes while waiting to go back to it", async () => {
    const site = inAppSite();
    const here = new Set(['search', 'pay']);
    location.pathname = '/checkout';
    const kirora = await signedIn(site);
    site.stream('delivery', tour(here));
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    await stepSettled();
    const { handlers } = screen.drawn[0]!;
    handlers.entered('name', 'Ada');
    handlers.activate('next', [{ type: 'goToStep', stepId: 'two' }]);
    await stepSettled();
    here.delete('search');
    handlers.activate('back', [{ type: 'back' }]);
    expect(screen.drawn[0]!.steps).toEqual(['two']);
    handlers.close(false);
    await vi.waitFor(() =>
      expect(site.reports().map(({ type }) => type)).toContain('dismissed'),
    );
    await aMoment();
    expect(site.reports().filter(({ type }) => type === 'answered')).toHaveLength(1);
    kirora.destroy();
  });

  it("doesn't close by itself while a tour's next step is awaited", async () => {
    const site = inAppSite();
    const here = new Set(['search']);
    location.pathname = '/checkout';
    const kirora = await signedIn(site);
    const delivery = tour(here);
    delivery.display = {
      ...delivery.display,
      autoDismiss: { value: 3, unit: 'seconds' },
    } as never;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      site.stream('delivery', delivery);
      await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
      const { handlers } = screen.drawn[0]!;
      handlers.inView(true);
      vi.advanceTimersByTime(2_000);
      handlers.activate('next', [{ type: 'goToStep', stepId: 'two' }]);
      vi.advanceTimersByTime(4_000);
      expect(screen.drawn[0]!.removed).toBe(false);
      // Then the second left, once the step shows.
      here.add('pay');
      await vi.waitFor(() => expect(screen.drawn[0]!.steps).toEqual(['two']));
      vi.advanceTimersByTime(1_100);
      expect(screen.drawn[0]!.removed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
    kirora.destroy();
  });

  it('snoozes after a push prompt when the next step is on another page', async () => {
    const site = inAppSite();
    location.pathname = '/';
    const kirora = await signedIn(site, { push: {} });
    let answer!: (permission: string) => void;
    vi.spyOn(
      (kirora as unknown as { push: { requestPermission(): unknown } }).push,
      'requestPermission',
    ).mockReturnValue(new Promise((resolve) => (answer = resolve)));
    site.stream('delivery', tour(new Set(['search', 'pay'])));
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    await stepSettled();
    screen.drawn[0]!.handlers.activate('later', [
      { type: 'goToStep', stepId: 'two' },
      { type: 'requestPushPermission', marketingConsent: false },
      { type: 'snooze', ms: 3_600_000 },
    ]);
    // Looked at again while the prompt is open.
    kirora.resumeInApp();
    answer('granted');
    await vi.waitFor(() =>
      expect(site.reports().at(-1)).toMatchObject({
        type: 'dismissed',
        reason: 'snoozed',
      }),
    );
    expect(screen.drawn[0]!.removed).toBe(true);
    kirora.destroy();
  });

  it('reports no answer for a step still awaited when the tour closes', async () => {
    const site = inAppSite();
    location.pathname = '/checkout';
    const kirora = await signedIn(site);
    const delivery = tour(new Set(['search']));
    // Left alone, a checkbox answers false: only once the customer has seen it.
    delivery.steps[1]!.root = {
      type: 'checkbox',
      questionId: 'agree',
      label: 'I agree',
    } as never;
    site.stream('delivery', delivery);
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    await stepSettled();
    const { handlers } = screen.drawn[0]!;
    handlers.entered('name', 'Ada');
    handlers.activate('next', [{ type: 'goToStep', stepId: 'two' }]);
    handlers.close(false);
    await vi.waitFor(() =>
      expect(site.reports().map(({ type }) => type)).toContain('dismissed'),
    );
    await aMoment();
    expect(
      site
        .reports()
        .filter(({ type }) => type === 'answered')
        .map(({ answers }) => answers),
    ).toEqual([{ name: 'Ada' }]);
    kirora.destroy();
  });

  it.each([
    ['whose element is awaited', '/checkout'],
    ['on another page', '/'],
  ])('comes back from a snooze on the next step, %s, and not before', async (_, path) => {
    const site = inAppSite();
    const here = new Set(['search']);
    location.pathname = path;
    const kirora = await signedIn(site);
    site.stream('delivery', tour(here));
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    await stepSettled();
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    try {
      screen.drawn[0]!.handlers.activate('later', [
        { type: 'goToStep', stepId: 'two' },
        { type: 'snooze', ms: 3_600_000 },
      ]);
      expect(screen.drawn[0]!.removed).toBe(true);
      here.add('pay');
      location.pathname = '/checkout';
      await aMoment();
      history.pushState(null, '', '/checkout');
      await aMoment();
      expect(screen.drawn).toHaveLength(1);
      vi.setSystemTime(Date.now() + 3_600_001);
      history.pushState(null, '', '/checkout');
      await vi.waitFor(() => expect(screen.drawn).toHaveLength(2));
      await vi.waitFor(() =>
        expect(
          site
            .reports()
            .filter(({ type }) => type === 'stepViewed')
            .map(({ stepId }) => stepId),
        ).toEqual(['one', 'two']),
      );
    } finally {
      vi.useRealTimers();
      kirora.destroy();
    }
  });

  it('ends a tour when a step on its own page finds no element there', async () => {
    const site = inAppSite();
    const search = {};
    vi.stubGlobal('document', {
      ...document,
      querySelector: (selector: string) =>
        selector === '[data-kirora-element="search"]' ? search : null,
    });
    const kirora = await signedIn(site);
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    });
    try {
      site.stream(
        'delivery',
        signInModal({
          display: { mode: 'tooltip', elementId: 'search' },
          steps: [
            { id: 'one', root: { type: 'text', text: 'Search here' } },
            {
              id: 'two',
              root: { type: 'text', text: 'Pay here' },
              target: { elementId: 'pay' },
              pageRules: { include: [{ platform: 'web', value: '/checkout' }] },
            },
          ],
        }),
      );
      await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
      screen.drawn[0]!.handlers.activate('next', [
        { type: 'goToStep', stepId: 'two' },
      ] as never);
      expect(screen.drawn[0]!.removed).toBe(true);
      location.pathname = '/checkout';
      kirora.resumeInApp();
      await vi.advanceTimersByTimeAsync(6_000);
      await vi.waitFor(() =>
        expect(site.reports().find(({ type }) => type === 'failed')).toMatchObject({
          reason: 'elementMissing',
          stepId: 'two',
        }),
      );
    } finally {
      vi.useRealTimers();
    }
    kirora.destroy();
  });

  it("ends a tour for the visit when a step's element doesn't come", async () => {
    const site = inAppSite();
    const search = {};
    vi.stubGlobal('document', {
      ...document,
      querySelector: (selector: string) =>
        selector === '[data-kirora-element="search"]' ? search : null,
    });
    const kirora = await signedIn(site);
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    });
    try {
      site.stream(
        'delivery',
        signInModal({
          display: { mode: 'tooltip', elementId: 'search' },
          steps: [
            { id: 'one', root: { type: 'text', text: 'Search here' } },
            {
              id: 'two',
              root: { type: 'text', text: 'Filter here' },
              target: { elementId: 'filter' },
            },
          ],
        }),
      );
      await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
      screen.drawn[0]!.handlers.activate('next', [
        { type: 'goToStep', stepId: 'two' },
      ] as never);
      await vi.advanceTimersByTimeAsync(1_000);
      // The page changes meanwhile: the wait goes on.
      kirora.resumeInApp();
      await vi.advanceTimersByTimeAsync(3_000);
      expect(screen.drawn[0]!.removed).toBe(false);
      await vi.advanceTimersByTimeAsync(1_500);
      expect(screen.drawn[0]!.removed).toBe(true);
      await vi.waitFor(() =>
        expect(site.reports().find(({ type }) => type === 'failed')).toMatchObject({
          reason: 'elementMissing',
          stepId: 'two',
        }),
      );
      // Not back this visit.
      kirora.resumeInApp();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(screen.drawn).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
    kirora.destroy();
  });

  it('answers the words of an "Other" option under their own id, while it is chosen', async () => {
    const site = inAppSite();
    const kirora = await signedIn(site);
    site.stream(
      'delivery',
      signInModal({
        steps: [
          {
            id: 'ask',
            root: {
              type: 'column',
              children: [
                {
                  type: 'choicePicker',
                  questionId: 'source',
                  label: 'How did you hear about us?',
                  options: [
                    { value: 'friend', label: 'A friend' },
                    {
                      value: 'other',
                      label: 'Other',
                      text: { questionId: 'sourceOther' },
                    },
                  ],
                },
              ],
            },
          },
        ],
      }),
    );
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    const { handlers } = screen.drawn[0]!;
    handlers.entered('source', ['other']);
    handlers.entered('sourceOther', ' A podcast ');
    handlers.activate('done', [{ type: 'complete' }] as never);
    await vi.waitFor(() =>
      expect(site.reports().find(({ type }) => type === 'completed')?.answers).toEqual({
        source: 'other',
        sourceOther: 'A podcast',
      }),
    );
    kirora.destroy();
  });

  it('stops at an action that fails before a submit, and skips one after it', async () => {
    const site = inAppSite();
    const kirora = await signedIn(site, {
      handleInAppAction: () => {
        throw new Error('no such screen');
      },
    });
    site.stream('delivery', survey());
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    const { handlers } = screen.drawn[0]!;
    handlers.entered('email', 'a@shop.example');
    const [submit, broken, link, dismiss] = [
      { type: 'submit' },
      { type: 'performAction', action: 'broken' },
      { type: 'openUrl', url: 'unlisted://orders' },
      { type: 'dismiss' },
    ] as Action[];
    handlers.activate('next', [broken!, submit!, dismiss!]);
    handlers.activate('next', [link!, submit!, dismiss!]);
    expect(screen.drawn[0]!.removed).toBe(false);
    // Still open, so a change counts.
    handlers.entered('email', 'b@shop.example');
    handlers.activate('next', [submit!, broken!, link!, dismiss!]);
    expect(screen.drawn[0]!.removed).toBe(true);
    await vi.waitFor(() =>
      expect(
        site
          .reports()
          .filter(({ type }) => type === 'completed')
          .map(({ answers }) => answers),
      ).toEqual([{ email: 'b@shop.example', copy: false }]),
    );
    kirora.destroy();
  });

  it('blocks a step until it is answered, then reports its answers and the response', async () => {
    const site = inAppSite();
    const kirora = await signedIn(site);
    site.stream('delivery', survey());
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    const { handlers, steps, problems } = screen.drawn[0]!;
    const wait = () => new Promise((resolve) => setTimeout(resolve, 320));

    handlers.activate('next', [{ type: 'goToStep', stepId: 'rate' }]);
    expect(problems).toEqual([['email']]);
    handlers.entered('email', 'a@shop.example');
    // With something entered, a tap outside no longer closes it.
    handlers.close(true);
    expect(screen.drawn[0]!.removed).toBe(false);
    handlers.activate('next', [{ type: 'goToStep', stepId: 'rate' }]);
    handlers.entered('rating', [2]);
    await wait();
    handlers.activate('send', [{ type: 'submit' }]);
    // A submit on the last step ends the message.
    expect(steps).toEqual(['rate']);
    expect(screen.drawn[0]!.removed).toBe(true);

    await vi.waitFor(() =>
      expect(
        site
          .reports()
          .filter(({ type }) => type === 'answered' || type === 'completed')
          .map(({ type, stepId, answers }) => ({ type, stepId, answers })),
      ).toEqual([
        {
          type: 'answered',
          stepId: 'ask',
          answers: { email: 'a@shop.example', copy: false },
        },
        {
          type: 'completed',
          stepId: undefined,
          answers: { email: 'a@shop.example', copy: false, rating: 2 },
        },
      ]),
    );
    kirora.destroy();
  });

  it('asks only the questions on the tab showing', async () => {
    const site = inAppSite();
    const kirora = await signedIn(site);
    const plans = (questionId: string) => ({
      type: 'choicePicker',
      questionId,
      label: 'Plan',
      required: true,
      options: [
        { value: 'plus', label: 'Plus', detail: '$10' },
        { value: 'pro', label: 'Pro' },
      ],
    });
    site.stream(
      'delivery',
      signInModal({
        steps: [
          {
            id: 'pick',
            root: {
              type: 'column',
              children: [
                {
                  type: 'tabs',
                  tabs: [
                    { label: 'Monthly', children: [plans('monthly')] },
                    { label: 'Yearly', children: [plans('yearly')] },
                  ],
                },
                {
                  type: 'button',
                  id: 'choose',
                  text: 'Choose',
                  actions: [{ type: 'submit' }],
                },
              ],
            },
          },
        ],
      }),
    );
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    const { handlers, problems, delivery } = screen.drawn[0]!;
    const root = delivery.steps[0]!.root as Extract<Component, { children: Component[] }>;
    const tabs = root.children[0] as Extract<Component, { type: 'tabs' }>;

    handlers.activate('choose', [{ type: 'submit' }]);
    handlers.entered('monthly', ['pro']);
    // The customer switches to Yearly: only its question blocks, and only it's answered.
    handlers.keep(tabs.key, [1]);
    handlers.activate('choose', [{ type: 'submit' }]);
    handlers.entered('yearly', ['plus']);
    handlers.activate('choose', [{ type: 'submit' }]);
    expect(problems).toEqual([['monthly'], ['yearly']]);
    await vi.waitFor(() =>
      expect(
        site
          .reports()
          .filter(({ type }) => type === 'completed')
          .map(({ answers }) => answers),
      ).toEqual([{ yearly: 'plus' }]),
    );
    kirora.destroy();
  });

  it('runs the actions after a push prompt once it closes', async () => {
    const site = inAppSite();
    const handleInAppAction = vi.fn();
    const kirora = await signedIn(site, { push: {}, handleInAppAction });
    let answer!: (permission: string) => void;
    const prompt = vi
      .spyOn(
        (kirora as unknown as { push: { requestPermission(): unknown } }).push,
        'requestPermission',
      )
      .mockReturnValue(new Promise((resolve) => (answer = resolve)));
    site.stream('delivery', signInModal());
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));

    screen.drawn[0]!.handlers.activate('secure', [
      { type: 'requestPushPermission', marketingConsent: false },
      { type: 'performAction', action: 'openChat' },
    ]);
    expect(prompt).toHaveBeenCalledOnce();
    expect(handleInAppAction).not.toHaveBeenCalled();
    answer('denied');
    await vi.waitFor(() => expect(handleInAppAction).toHaveBeenCalledOnce());
    kirora.destroy();
  });

  it("doesn't report a message as expired once it was displayed, after a reload", async () => {
    const site = inAppSite();
    const first = await signedIn(site);
    site.stream(
      'delivery',
      signInModal({ expiresAt: new Date(Date.now() + 1_400).toISOString() }),
    );
    site.stream('ready', { stateVersion: 1 });
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    screen.drawn[0]!.handlers.inView(true);
    const types = () => site.reports().map(({ type }) => type);
    await vi.waitFor(() => expect(types()).toContain('displayed'), 2_000);
    first.destroy();
    await new Promise((resolve) => setTimeout(resolve, 450));
    await signedIn(site);
    await aMoment();
    expect(types()).not.toContain('failed');
  });

  it('makes room for reports by dropping displays, never answers', async () => {
    const site = inAppSite();
    site.reportsDown = 503;
    const kirora = await signedIn(site);
    const { namespace } = (kirora as unknown as { api: { namespace: string } }).api;
    const key = `kirora:in-app-reports:${namespace}`;
    const waiting = (reportId: string, type: string, own?: true) => ({
      owner: 'alice',
      report: {
        reportId,
        type,
        messageId: 'msg_1',
        revision: 1,
        occurredAt: new Date().toISOString(),
      },
      own,
    });
    localStorage.setItem(
      key,
      JSON.stringify([
        waiting('answer', 'answered'),
        waiting('choice', 'clicked', true),
        ...Array.from({ length: 498 }, (_, index) =>
          waiting(`seen_${index}`, 'displayed'),
        ),
      ]),
    );
    site.stream('delivery', signInModal());
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    screen.drawn[0]!.handlers.activate('mine', [{ type: 'dismiss' }]);
    const stored = () =>
      (
        JSON.parse(localStorage.getItem(key)!) as { report: Record<string, string> }[]
      ).map(({ report }) => report);
    await vi.waitFor(() =>
      expect(stored().some(({ type }) => type === 'dismissed')).toBe(true),
    );
    expect(stored()).toHaveLength(500);
    expect(
      stored()
        .slice(0, 2)
        .map(({ reportId }) => reportId),
    ).toEqual(['answer', 'choice']);
    expect(stored().some(({ reportId }) => reportId === 'seen_0')).toBe(false);
    localStorage.removeItem(key);
  });

  it("tells the app when Kirora refuses the user's token for reports", async () => {
    const site = inAppSite();
    const onAuthenticationFailed = vi.fn();
    const kirora = await signedIn(site, { onAuthenticationFailed });
    site.reportsDown = 401;
    site.stream('delivery', signInModal());
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    screen.drawn[0]!.handlers.activate('secure', [
      { type: 'track', name: 'Security Opened' },
    ]);
    await vi.waitFor(() =>
      expect(onAuthenticationFailed).toHaveBeenCalledWith('refused'),
    );
    kirora.destroy();
  });

  it('records marketing consent only for the user who saw the message', async () => {
    const site = inAppSite();
    const kirora = await signedIn(site, { push: {} });
    let answer!: (permission: string) => void;
    vi.spyOn(
      (kirora as unknown as { push: { requestPermission(): unknown } }).push,
      'requestPermission',
    ).mockReturnValue(new Promise((resolve) => (answer = resolve)));
    site.stream('delivery', signInModal());
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));

    screen.drawn[0]!.handlers.activate('secure', [
      { type: 'requestPushPermission', marketingConsent: true },
    ]);
    // Bob signs in while Alice's prompt is open; Alice allows.
    await kirora.identify(tokenFor('bob'));
    answer('granted');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(site.sent.filter(({ path }) => path === '/push-consent')).toEqual([]);
    kirora.destroy();
  });

  it('shows nothing asked for on demand whose sending is recalled while Kirora answers', async () => {
    const site = inAppSite();
    const kirora = await signedIn(site);
    let answer!: (response: Response) => void;
    site.held.set('/in-app/show', new Promise((resolve) => (answer = resolve)));
    const showing = kirora.showMessage('cmp_1');
    await vi.waitFor(() =>
      expect(site.sent.filter(({ path }) => path === '/in-app/show')).toHaveLength(1),
    );
    site.stream('recall', { dispatchId: 'dsp_signin' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    answer(
      Response.json({
        data: {
          decision: 'show',
          delivery: signInModal(),
          serverTime: new Date().toISOString(),
        },
      }),
    );
    await showing;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.drawn).toHaveLength(0);
    kirora.destroy();
  });

  it('closes every copy of a recalled sending, on screen or waiting', async () => {
    const site = inAppSite();
    const kirora = await signedIn(site);
    site.stream('delivery', signInModal());
    site.stream('delivery', signInModal({ messageId: 'msg_copy', priority: 1 }));
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));

    site.stream('recall', { dispatchId: 'dsp_signin' });
    await vi.waitFor(() => expect(screen.drawn[0]!.removed).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.drawn).toHaveLength(1);
    expect(site.confirms()).toHaveLength(1);
    expect(site.reports().map(({ type }) => type)).not.toContain('dismissed');
    kirora.destroy();
  });

  it('waits longer each time a message fails to draw', async () => {
    const site = inAppSite();
    const kirora = await signedIn(site);
    screen.failing = true;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    try {
      site.stream('delivery', signInModal());
      await vi.waitFor(() => expect(site.confirms()).toHaveLength(1));
      for (let second = 0; second < 60; second++) {
        await vi.advanceTimersByTimeAsync(1_000);
      }
      // 5 s, then about 10 and 20: not every 5 s.
      expect(site.confirms().length).toBeLessThanOrEqual(5);
    } finally {
      screen.failing = false;
      vi.useRealTimers();
      kirora.destroy();
    }
  });

  it('waits instead of drawing when the page changes while Kirora confirms', async () => {
    const site = inAppSite();
    const kirora = await signedIn(site);
    location.pathname = '/checkout';
    // The customer leaves the page before Kirora answers.
    site.confirm = () => {
      location.pathname = '/orders';
      return { decision: 'show', serverTime: new Date().toISOString() };
    };
    site.stream(
      'delivery',
      signInModal({ pageRules: { include: [{ platform: 'web', value: '/checkout' }] } }),
    );
    await vi.waitFor(() => expect(site.confirms()).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.drawn).toHaveLength(0);
    kirora.destroy();
    location.pathname = '/';
  });

  it("doesn't report an image or video that fails after the user signed out", async () => {
    const site = inAppSite();
    const kirora = await signedIn(site);
    site.stream('delivery', signInModal());
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    const { handlers } = screen.drawn[0]!;
    await kirora.logout();

    // Late, from an image or player still loading when the message went.
    handlers.imageFailed();
    handlers.video('clip', 'failed');
    await kirora.identify(tokenFor('alice'));
    await kirora.flush();
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(site.reports().map(({ type }) => type)).not.toContain('failed');
    kirora.destroy();
  });

  it('reports a video started and completed once a display, even when its step is drawn again', async () => {
    const site = inAppSite();
    const kirora = await signedIn(site);
    site.stream('delivery', signInModal());
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    const { handlers } = screen.drawn[0]!;
    // Played, then drawn again on going back to its step, and played again.
    for (let drawn = 0; drawn < 2; drawn++) {
      handlers.video('clip', 'started');
      handlers.video('clip', 'completed');
    }
    await kirora.flush();
    await vi.waitFor(() =>
      expect(site.reports().map(({ type }) => type)).toContain('videoCompleted'),
    );
    const types = site.reports().map(({ type }) => type);
    expect(types.filter((type) => type === 'videoStarted')).toHaveLength(1);
    expect(types.filter((type) => type === 'videoCompleted')).toHaveLength(1);
    kirora.destroy();
  });

  it('counts a message displayed after a second in view, however often that is checked', async () => {
    const site = inAppSite();
    const kirora = await signedIn(site);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      site.stream('delivery', signInModal());
      await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
      for (let check = 0; check < 5; check++) {
        screen.drawn[0]!.handlers.inView(true);
        vi.advanceTimersByTime(300);
      }
    } finally {
      vi.useRealTimers();
    }
    await vi.waitFor(() =>
      expect(site.reports().map(({ type }) => type)).toContain('displayed'),
    );
    kirora.destroy();
  });

  it('completes a submitted survey before the push prompt, which it may not outlast', async () => {
    const site = inAppSite();
    const kirora = await signedIn(site, { push: {} });
    vi.spyOn(
      (kirora as unknown as { push: { requestPermission(): unknown } }).push,
      'requestPermission',
    ).mockReturnValue(new Promise(() => undefined));
    site.stream('delivery', signInModal());
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    await stepSettled();
    const { handlers } = screen.drawn[0]!;
    handlers.activate('secure', [
      { type: 'submit' },
      { type: 'requestPushPermission', marketingConsent: false },
    ]);
    handlers.close(false);
    await vi.waitFor(() =>
      expect(site.reports().map(({ type }) => type)).toEqual([
        'displayed',
        'stepViewed',
        'clicked',
        'completed',
        'dismissed',
      ]),
    );
    kirora.destroy();
  });

  it('completes a submitted survey before a push prompt that follows showMessage', async () => {
    const site = inAppSite();
    const kirora = await signedIn(site, { push: {} });
    vi.spyOn(
      (kirora as unknown as { push: { requestPermission(): unknown } }).push,
      'requestPermission',
    ).mockReturnValue(new Promise(() => undefined));
    site.stream('delivery', signInModal());
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    await stepSettled();
    screen.drawn[0]!.handlers.activate('secure', [
      { type: 'submit' },
      { type: 'showMessage' },
      { type: 'requestPushPermission', marketingConsent: false },
    ] as never);
    // The prompt is still open.
    await vi.waitFor(() =>
      expect(site.reports().map(({ type }) => type)).toContain('completed'),
    );
    kirora.destroy();
  });

  it('waits for the push prompt before closing by itself, so the actions after it run', async () => {
    const site = inAppSite();
    const handleInAppAction = vi.fn();
    const kirora = await signedIn(site, { push: {}, handleInAppAction });
    let answer!: (permission: string) => void;
    vi.spyOn(
      (kirora as unknown as { push: { requestPermission(): unknown } }).push,
      'requestPermission',
    ).mockReturnValue(new Promise((resolve) => (answer = resolve)));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      site.stream(
        'delivery',
        signInModal({
          display: { mode: 'modal', autoDismiss: { value: 3, unit: 'seconds' } },
        }),
      );
      await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
      const { handlers } = screen.drawn[0]!;
      handlers.inView(true);
      vi.advanceTimersByTime(1_000);
      handlers.activate('secure', [
        { type: 'requestPushPermission', marketingConsent: false },
        { type: 'performAction', action: 'after' },
      ]);
      vi.advanceTimersByTime(20_000);
      expect(screen.drawn[0]!.removed).toBe(false);
      answer('granted');
      await vi.waitFor(() => expect(handleInAppAction).toHaveBeenCalledTimes(1));
      // Then the 2 seconds left.
      vi.advanceTimersByTime(1_800);
      expect(screen.drawn[0]!.removed).toBe(false);
      vi.advanceTimersByTime(300);
      expect(screen.drawn[0]!.removed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
    kirora.destroy();
  });

  it('closes by itself after autoDismiss, waiting while the pointer is inside', async () => {
    const site = inAppSite();
    const kirora = await signedIn(site);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      site.stream(
        'delivery',
        signInModal({
          display: { mode: 'modal', autoDismiss: { value: 3, unit: 'seconds' } },
        }),
      );
      await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
      const hold = (inside: boolean) => screen.drawn[0]!.handlers.hold(inside);
      // Not counted while it's still loading, out of sight.
      vi.advanceTimersByTime(5_000);
      expect(screen.drawn[0]!.removed).toBe(false);
      screen.drawn[0]!.handlers.inView(true);
      vi.advanceTimersByTime(1_000);
      hold(true);
      vi.advanceTimersByTime(5_000);
      expect(screen.drawn[0]!.removed).toBe(false);
      hold(false);
      vi.advanceTimersByTime(2_100);
      expect(screen.drawn[0]!.removed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
    await vi.waitFor(() =>
      expect(site.reports().at(-1)).toMatchObject({
        type: 'dismissed',
        reason: 'autoDismiss',
      }),
    );
    kirora.destroy();
  });

  it("passes on the choice of the tab showing, keeping each tab's own", async () => {
    const site = inAppSite();
    const handleDeepLink = vi.fn<(url: string) => boolean>(() => true);
    const handleInAppAction = vi.fn();
    const kirora = await signedIn(site, { handleDeepLink, handleInAppAction });
    const picker = planPicker();
    const { children } = picker.steps[0]!.root;
    const actionsOf = (id: string) => children.find((child) => child.id === id)!.actions!;
    const checked = checkDelivery(picker);
    const root = (checked.kind === 'ok' &&
      checked.delivery.steps[0]!.root) as unknown as {
      children: { key: string; tabs: { children: { key: string }[] }[] }[];
    };
    const { key: tabs, tabs: panels } = root.children[1]!;
    const [monthly, yearly] = panels.map(({ children }) => children[0]!.key);
    site.stream('delivery', picker);
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    const { handlers } = screen.drawn[0]!;
    const pay = () =>
      handlers.activate('native_checkout', [
        { type: 'submit' },
        { type: 'performAction', action: 'pay', value: 'none', valueQuestionId: 'plan' },
        { type: 'goToStep', stepId: 'plans' },
      ]);

    // Nothing chosen on the yearly tab: the monthly choice isn't its answer.
    handlers.entered(monthly!, ['pro_monthly']);
    handlers.keep(tabs, [1]);
    pay();
    expect(handleInAppAction).not.toHaveBeenCalled();
    handlers.activate('ask', [
      { type: 'performAction', action: 'ask', value: 'none', valueQuestionId: 'plan' },
      {
        type: 'openUrl',
        url: 'https://acme.test/ask',
        answerParameters: [
          { name: 'plan', questionId: 'plan' },
          { name: 'size', questionId: 'size' },
        ],
      },
    ]);
    expect(handleInAppAction.mock.lastCall![0]).toMatchObject({ value: 'none' });
    expect(handleDeepLink).toHaveBeenLastCalledWith('https://acme.test/ask');

    handlers.entered(yearly!, ['plus_yearly']);
    pay();
    expect(handleInAppAction.mock.lastCall![0]).toMatchObject({ value: 'plus_yearly' });
    // Back on the first tab, its own choice is still there.
    handlers.keep(tabs, [0]);
    expect(handlers.entry(monthly!)).toEqual(['pro_monthly']);
    handlers.activate('checkout', actionsOf('checkout') as never);
    expect(handleDeepLink).toHaveBeenLastCalledWith(
      'https://acme.test/checkout?source=in_app&plan=pro_monthly#plans',
    );
    await vi.waitFor(() =>
      expect(site.reports().find(({ type }) => type === 'completed')).toMatchObject({
        answers: { plan: 'pro_monthly' },
      }),
    );
    kirora.destroy();
  });

  it("closes a thank-you after its step's own time, which Back cancels", async () => {
    const site = inAppSite();
    const kirora = await signedIn(site);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      for (const [messageId, submits, reason] of [
        ['msg_a', true, 'completed'],
        ['msg_b', false, 'autoDismiss'],
      ] as const) {
        const picker = planPicker();
        site.stream('delivery', { ...picker, messageId });
        await vi.waitFor(() =>
          expect(screen.drawn.at(-1)!.delivery.messageId).toBe(messageId),
        );
        const message = screen.drawn.at(-1)!;
        const { handlers } = message;
        const go = () =>
          handlers.activate('go', [
            ...(submits ? [{ type: 'submit' as const }] : []),
            { type: 'goToStep', stepId: 'thanks' },
          ]);
        handlers.inView(true);
        // Something entered stops the display's time, but not a step's own.
        handlers.entered('plan', ['pro_monthly']);
        if (!submits) {
          go();
          vi.advanceTimersByTime(3_000);
          handlers.activate('back', [{ type: 'back' }]);
          vi.advanceTimersByTime(10_000);
          expect(message.removed).toBe(false);
        }
        go();
        vi.advanceTimersByTime(3_000);
        handlers.hold(true);
        vi.advanceTimersByTime(5_000);
        expect(message.removed).toBe(false);
        handlers.hold(false);
        vi.advanceTimersByTime(900);
        expect(message.removed).toBe(false);
        vi.advanceTimersByTime(200);
        expect(message.removed).toBe(true);
        await vi.waitFor(() =>
          expect(
            site
              .reports()
              .find(
                (report) => report.messageId === messageId && report.type === 'dismissed',
              ),
          ).toMatchObject({ reason }),
        );
      }
    } finally {
      vi.useRealTimers();
    }
    kirora.destroy();
  });

  it('shows an exitIntent message only once the pointer leaves through the top', async () => {
    const site = inAppSite();
    const listeners: Record<string, (event: unknown) => void> = {};
    Object.assign(document, {
      addEventListener: (name: string, listener: (event: unknown) => void) => {
        listeners[name] = listener;
      },
    });
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    const kirora = await signedIn(site);
    site.stream(
      'delivery',
      signInModal({ display: { mode: 'modal', exitIntent: true } }),
    );
    await vi.waitFor(() => expect(listeners.mouseout).toBeDefined());
    // Into another element, or out through the side: not leaving.
    listeners.mouseout!({ relatedTarget: {}, clientY: 0 });
    listeners.mouseout!({ relatedTarget: null, clientY: 200 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.drawn).toHaveLength(0);

    listeners.mouseout!({ relatedTarget: null, clientY: -2 });
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    kirora.destroy();
  });

  it('stays on screen until it expires, even weeks ahead', async () => {
    const site = inAppSite();
    const kirora = await signedIn(site);
    const day = 24 * 60 * 60_000;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      site.stream(
        'delivery',
        signInModal({ expiresAt: new Date(Date.now() + 40 * day).toISOString() }),
      );
      await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
      // Past the longest a timer can wait, about 25 days.
      vi.advanceTimersByTime(30 * day);
      expect(screen.drawn[0]!.removed).toBe(false);
      vi.advanceTimersByTime(10 * day);
      expect(screen.drawn[0]!.removed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
    kirora.destroy();
  });

  it('goes back to waiting on a page its rules leave out, then shows again at once', async () => {
    const site = inAppSite();
    const kirora = await signedIn(site);
    site.stream(
      'delivery',
      signInModal({
        display: { mode: 'modal', delay: { value: 1, unit: 'seconds' } },
        pageRules: { include: [{ platform: 'web', value: '/' }] },
      }),
    );
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1), { timeout: 2_000 });

    location.pathname = '/checkout';
    kirora.resumeInApp();
    expect(screen.drawn[0]!.removed).toBe(true);
    location.pathname = '/';
    kirora.resumeInApp();
    // Ready since it was displayed: it doesn't wait out its delay again.
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(2), { timeout: 500 });
    expect(site.reports().map(({ type }) => type)).not.toContain('dismissed');
    kirora.destroy();
  });

  it('goes on with a banner left part way through as the same display, unless it was revised', async () => {
    vi.stubGlobal('innerWidth', 1280);
    const site = inAppSite();
    const kirora = await signedIn(site);
    const banner = {
      ...survey(),
      display: { mode: 'banner', position: 'bottom' },
      pageRules: { include: [{ platform: 'web', value: '/' }] },
    };
    const leaveAndReturn = async () => {
      const drawn = screen.drawn.length;
      location.pathname = '/checkout';
      kirora.resumeInApp();
      expect(screen.drawn[drawn - 1]!.removed).toBe(true);
      location.pathname = '/';
      kirora.resumeInApp();
      await vi.waitFor(() => expect(screen.drawn).toHaveLength(drawn + 1));
      return screen.drawn[drawn]!.handlers;
    };
    site.stream('delivery', banner);
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));

    // Nothing entered on its first step: it starts again, confirmed again.
    let handlers = await leaveAndReturn();
    expect(site.confirms()).toHaveLength(2);

    handlers.entered('email', 'a@shop.example');
    handlers.activate('next', [{ type: 'goToStep', stepId: 'rate' }]);
    await stepSettled();
    handlers = await leaveAndReturn();
    expect(site.confirms()).toHaveLength(2);
    expect(handlers.entry('email')).toBe('a@shop.example');
    handlers.entered('rating', [3]);
    handlers.activate('send', [{ type: 'submit' }]);
    await vi.waitFor(() =>
      expect(site.reports().map(({ type }) => type)).toContain('completed'),
    );
    const reports = site.reports();
    expect(reports.find(({ type }) => type === 'completed')).toMatchObject({
      answers: { email: 'a@shop.example', copy: false, rating: 3 },
    });
    expect(new Set(reports.map(({ displayId }) => displayId)).size).toBe(1);
    expect(
      reports
        .filter(({ type }) => type === 'displayed' || type === 'stepViewed')
        .map(({ type, stepId }) => [type, stepId]),
    ).toEqual([
      ['displayed', undefined],
      ['stepViewed', 'ask'],
      ['stepViewed', 'rate'],
    ]);

    // Left part way through, then revised: the new one starts from its first step.
    site.stream('delivery', { ...banner, messageId: 'msg_other' });
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(4));
    screen.drawn[3]!.handlers.entered('email', 'b@shop.example');
    location.pathname = '/checkout';
    kirora.resumeInApp();
    site.stream('delivery', { ...banner, messageId: 'msg_other', revision: 2 });
    location.pathname = '/';
    kirora.resumeInApp();
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(5));
    expect(site.confirms()).toHaveLength(4);
    expect(screen.drawn[4]!.handlers.entry('email')).toBeUndefined();

    // Revised while still on screen, then left: the same.
    screen.drawn[4]!.handlers.entered('email', 'c@shop.example');
    site.stream('delivery', { ...banner, messageId: 'msg_other', revision: 3 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    handlers = await leaveAndReturn();
    expect(site.confirms()).toHaveLength(5);
    expect(handlers.entry('email')).toBeUndefined();
    kirora.destroy();
  });

  it('gives a thank-you left and returned to only the time it had left', async () => {
    vi.stubGlobal('innerWidth', 1280);
    const site = inAppSite();
    const kirora = await signedIn(site);
    const thanks = {
      id: 'thanks',
      autoDismiss: { value: 3, unit: 'seconds' },
      root: { type: 'column', children: [{ type: 'text', text: 'Thanks' }] },
    };
    site.stream('delivery', {
      ...survey(),
      display: { mode: 'banner', position: 'bottom' },
      pageRules: { include: [{ platform: 'web', value: '/' }] },
      steps: [...survey().steps, thanks],
    });
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    screen.drawn[0]!.handlers.inView(true);
    screen.drawn[0]!.handlers.entered('email', 'a@shop.example');
    screen.drawn[0]!.handlers.activate('skip', [{ type: 'goToStep', stepId: 'thanks' }]);
    await new Promise((resolve) => setTimeout(resolve, 100));

    location.pathname = '/checkout';
    kirora.resumeInApp();
    const timers = vi.spyOn(globalThis, 'setTimeout');
    location.pathname = '/';
    kirora.resumeInApp();
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(2));
    screen.drawn[1]!.handlers.inView(true);
    const waits = timers.mock.calls.map(([, ms]) => ms ?? 0);
    expect(waits.filter((ms) => ms > 2000 && ms < 2950)).toHaveLength(1);
    expect(waits).not.toContain(3000);
    timers.mockRestore();
    kirora.destroy();
  });

  it('reports a close as dismissed, and never shows a closed message again', async () => {
    const site = inAppSite();
    const kirora = await signedIn(site);
    site.stream('delivery', signInModal());
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));

    screen.drawn[0]!.handlers.close(false);
    await vi.waitFor(() =>
      expect(site.reports().map(({ type }) => type)).toEqual([
        'displayed',
        'stepViewed',
        'dismissed',
      ]),
    );

    // Sent again, as after a reconnect: discarded, even as a newer revision.
    site.stream('delivery', signInModal());
    site.stream('delivery', signInModal({ revision: 2 }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.drawn).toHaveLength(1);
    expect(site.confirms()).toHaveLength(1);
    kirora.destroy();
  });

  it('shows a message waiting for a page view when one is tracked', async () => {
    const site = inAppSite();
    const kirora = await signedIn(site);
    site.stream('delivery', signInModal({ trigger: { event: 'Page Viewed' } }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.drawn).toHaveLength(0);
    kirora.trackPageView();
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    kirora.destroy();
  });

  it("doesn't wait its delay again once displayed, when its event comes again", () => {
    inAppSite();
    const checked = checkDelivery(
      signInModal({
        trigger: { event: 'Product Viewed' },
        display: { mode: 'modal', delay: { value: 30, unit: 'seconds' } },
      }),
    );
    const { delivery } = checked as { delivery: Delivery };
    const timing = new Timing(undefined, 'timing', () => undefined);
    timing.eventTracked('Product Viewed', {}, [delivery]);
    expect(timing.readyIn(delivery, true)).toBeGreaterThan(29_000);
    timing.displayed(delivery.messageId);
    timing.eventTracked('Product Viewed', {}, [delivery]);
    expect(timing.readyIn(delivery, true)).toBe(0);
    timing.stop();
  });

  it("never throws from track() for a message's trigger, whatever the properties", async () => {
    const site = inAppSite();
    const kirora = await signedIn(site);
    site.stream(
      'delivery',
      signInModal({
        trigger: {
          event: 'Plan Viewed',
          where: [{ property: 'plan', operator: 'equals', value: 'pro' }],
        },
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    const throwing = Object.defineProperty({}, 'plan', {
      enumerable: true,
      get: () => {
        throw new Error('no plan');
      },
    });
    expect(() => kirora.track('Plan Viewed', null as never)).not.toThrow();
    expect(() => kirora.track('Plan Viewed', throwing)).not.toThrow();
    kirora.destroy();
  });

  it('tells Kirora the placements on the page at Connect and when one appears', async () => {
    const site = inAppSite();
    const placement = (name: string) => ({ dataset: { kiroraPlacement: name } });
    let found = [placement('home-top')];
    document.querySelectorAll = (() => found) as never;
    const kirora = await signedIn(site);
    await vi.waitFor(() => expect(site.connects()).toHaveLength(1));
    expect(site.connects()[0]!.body).toMatchObject({ sdk: { placements: ['home-top'] } });

    found = [placement('home-top'), placement('cart')];
    history.pushState(null, '', '/cart');
    await vi.waitFor(() =>
      expect(
        site.sent.filter(({ path }) => path === '/in-app/sdk-details'),
      ).toMatchObject([{ body: { platform: 'web', placements: ['home-top', 'cart'] } }]),
    );
    kirora.destroy();
  });

  it('tells Kirora of a placement found while Connect was under way, once connected', async () => {
    const site = inAppSite();
    const placement = (name: string) => ({ dataset: { kiroraPlacement: name } });
    let found = [placement('home-top')];
    document.querySelectorAll = (() => found) as never;
    const kirora = new Kirora({ clientKey: 'kirora_pk_a', logLevel: 'none' });
    clients.push(kirora);
    await kirora.identify(tokenFor('alice'));
    await vi.waitFor(() => expect(site.connects()).toHaveLength(1));
    expect(site.connects()[0]!.body).toMatchObject({ sdk: { placements: ['home-top'] } });

    // Found before Kirora has answered: the Connect sent didn't name it.
    found = [placement('home-top'), placement('cart')];
    history.pushState(null, '', '/cart');
    await new Promise((resolve) => setTimeout(resolve, 50));
    site.stream('connected', { streamId: 'str_1', serverTime: new Date().toISOString() });
    await vi.waitFor(() =>
      expect(
        site.sent.filter(({ path }) => path === '/in-app/sdk-details'),
      ).toMatchObject([{ body: { placements: ['home-top', 'cart'] } }]),
    );
    kirora.destroy();
  });

  it('shows an inline message once its placement is on the page, and in its replacement', async () => {
    const site = inAppSite();
    let changed = () => {};
    vi.stubGlobal(
      'MutationObserver',
      class {
        constructor(callback: () => void) {
          changed = callback;
        }
        observe() {}
        disconnect() {}
      },
    );
    let placement: object | null = null;
    document.querySelector = (selector: string) =>
      selector === '[data-kirora-placement="home-top"]' ? placement : null;
    const kirora = await signedIn(site);
    site.stream(
      'delivery',
      signInModal({ display: { mode: 'inline', placementId: 'home-top' } }),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(site.confirms()).toHaveLength(0);

    placement = {};
    changed();
    await vi.waitFor(() => expect(site.confirms()).toHaveLength(1));

    // The page swaps the placement for a new one with the same name: it shows there.
    placement = {};
    changed();
    await vi.waitFor(() => expect(site.confirms()).toHaveLength(2));
    kirora.destroy();
  });

  it('continues a tooltip display when the page swaps its element', async () => {
    const site = inAppSite();
    let changed = () => {};
    vi.stubGlobal(
      'MutationObserver',
      class {
        constructor(callback: () => void) {
          changed = callback;
        }
        observe() {}
        disconnect() {}
      },
    );
    let element: object = {};
    document.querySelector = (selector: string) =>
      selector === '[data-kirora-element="export"]' ? element : null;
    const kirora = await signedIn(site);
    site.stream(
      'delivery',
      signInModal({ display: { mode: 'tooltip', elementId: 'export' } }),
    );
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    // A click reports the display first.
    screen.drawn[0]!.handlers.activate('secure', [{ type: 'track', name: 'tip' }]);

    element = {};
    changed();
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(2));
    screen.drawn[1]!.handlers.activate('secure', [{ type: 'track', name: 'tip' }]);
    await vi.waitFor(() =>
      expect(site.reports().filter(({ type }) => type === 'clicked')).toHaveLength(2),
    );
    expect(site.reports().filter(({ type }) => type === 'displayed')).toHaveLength(1);
    kirora.destroy();
  });

  it('waits on notYet, drops a message on doNotShow, and draws a revised one', async () => {
    const site = inAppSite();
    const kirora = await signedIn(site);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    let answers: unknown[] = [
      // Passed already: a retryAt too soon would have it ask without a pause.
      { decision: 'notYet', retryAt: new Date(Date.now() - 1_000).toISOString() },
      { decision: 'showRevised', delivery: signInModal({ revision: 2 }) },
    ];
    site.confirm = () => ({
      serverTime: new Date().toISOString(),
      ...(answers.shift() as object),
    });
    site.stream('delivery', signInModal());
    await vi.waitFor(() => expect(site.confirms()).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(4_500);
    expect(site.confirms()).toHaveLength(1);
    // Asked again after 5 seconds, and drawn as the revision Kirora sent.
    await vi.advanceTimersByTimeAsync(1_000);
    vi.useRealTimers();
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    expect(site.confirms()).toHaveLength(2);
    screen.drawn[0]!.handlers.activate('mine', [{ type: 'dismiss' }]);
    await vi.waitFor(() =>
      expect(site.reports()).toMatchObject([
        { type: 'displayed', revision: 2 },
        { type: 'stepViewed', revision: 2, stepId: 'main' },
        { type: 'dismissed', revision: 2 },
      ]),
    );

    answers = [{ decision: 'doNotShow' }];
    site.stream('delivery', signInModal({ messageId: 'msg_other' }));
    await vi.waitFor(() => expect(site.confirms()).toHaveLength(3));
    site.stream('delivery', signInModal({ messageId: 'msg_other' }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.drawn).toHaveLength(1);
    expect(site.confirms()).toHaveLength(3);
    kirora.destroy();
  });

  it('reports a message it cannot draw as unsupported, without confirming it', async () => {
    const site = inAppSite();
    const kirora = await signedIn(site);
    site.stream(
      'delivery',
      signInModal({ display: { mode: 'inbox', title: 'New sign-in' } }),
    );
    await vi.waitFor(() =>
      expect(site.reports()).toMatchObject([
        { type: 'unsupported', feature: 'inbox', messageId: 'msg_signin', revision: 1 },
      ]),
    );
    expect(site.confirms()).toHaveLength(0);
    kirora.destroy();
  });

  describe('custom HTML', () => {
    const withHtml = () => {
      const delivery = signInModal();
      delivery.steps[0]!.root.children.push({
        type: 'html',
        id: 'reports',
        html: '<p>Our new reports</p>',
        title: 'Our new reports',
      } as never);
      return delivery;
    };
    const browser = (userActivation: boolean) => {
      const stub: Record<string, unknown> = { ...navigator };
      delete stub.userActivation;
      if (userActivation) {
        stub.userActivation = { isActive: false };
      }
      vi.stubGlobal('navigator', stub);
    };

    it('is unsupported where the browser cannot tell a tap inside it', async () => {
      // Safari before 16.4 and Firefox before 120: a link in it could never open.
      const site = inAppSite();
      browser(false);
      const kirora = await signedIn(site, { allowCustomHtml: true });
      site.stream('delivery', withHtml());
      await vi.waitFor(() =>
        expect(site.reports()).toMatchObject([{ type: 'unsupported', feature: 'html' }]),
      );
      kirora.destroy();
    });

    it('tracks at most 10 events a display for its document', async () => {
      const site = inAppSite();
      browser(true);
      const kirora = await signedIn(site, { allowCustomHtml: true });
      site.stream('delivery', withHtml());
      await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));

      // A script could ask without a tap, as often as it likes (correction 20).
      for (let ask = 0; ask < 12; ask++) {
        screen.drawn[0]!.handlers.htmlAction(
          'reports',
          { type: 'track', name: 'Reports Seen' },
          false,
        );
      }
      await kirora.flush();

      const tracked = site.sent
        .filter(({ path }) => path === '/events/batch')
        .flatMap(({ body }) => body.events as { name: string }[])
        .filter(({ name }) => name === 'Reports Seen');
      expect(tracked).toHaveLength(10);
      kirora.destroy();
    });

    it('is shown where it can', async () => {
      const site = inAppSite();
      browser(true);
      const kirora = await signedIn(site, { allowCustomHtml: true });
      site.stream('delivery', withHtml());
      await vi.waitFor(() => expect(site.confirms()).toHaveLength(1));
      kirora.destroy();
    });
  });

  it('shows one message at a time, then the lowest priority value first', async () => {
    const site = inAppSite();
    const kirora = await signedIn(site);
    site.stream('delivery', signInModal({ messageId: 'msg_first', priority: 9 }));
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));

    // Both wait while the first is on screen.
    site.stream('delivery', signInModal({ messageId: 'msg_low', priority: 5 }));
    site.stream('delivery', signInModal({ messageId: 'msg_high', priority: 0 }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.drawn).toHaveLength(1);

    screen.drawn[0]!.handlers.close(false);
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(2));
    screen.drawn[1]!.handlers.close(false);
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(3));
    expect(screen.drawn.map(({ messageId }) => messageId)).toEqual([
      'msg_first',
      'msg_high',
      'msg_low',
    ]);
    kirora.destroy();
  });

  it('holds a revision in another place until that place is free', async () => {
    const site = inAppSite();
    vi.stubGlobal('innerWidth', 1280);
    const kirora = await signedIn(site);
    site.stream('delivery', signInModal({ messageId: 'msg_modal' }));
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));

    // A banner, revised into a modal while the first modal is on screen.
    site.confirm = () => ({
      decision: 'showRevised',
      serverTime: new Date().toISOString(),
      delivery: signInModal({ messageId: 'msg_banner', revision: 2 }),
    });
    site.stream(
      'delivery',
      signInModal({
        messageId: 'msg_banner',
        display: { mode: 'banner', position: 'top' },
      }),
    );
    await vi.waitFor(() =>
      expect(site.confirms().some(({ path }) => path.includes('msg_banner'))).toBe(true),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.drawn).toHaveLength(1);

    screen.drawn[0]!.handlers.close(false);
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(2));
    expect(screen.drawn[1]!.messageId).toBe('msg_banner');
    kirora.destroy();
  });

  it('waits as long as Kirora asked before connecting again, even back online', async () => {
    const site = inAppSite();
    const listeners: Record<string, () => void> = {};
    vi.stubGlobal('addEventListener', (name: string, listener: () => void) => {
      listeners[name] = listener;
    });
    site.connectStatuses = [
      new Response(null, { status: 503, headers: { 'retry-after': '60' } }),
    ];
    const kirora = new Kirora({ clientKey: 'kirora_pk_a', logLevel: 'none' });
    clients.push(kirora);
    await kirora.identify(tokenFor('alice'));
    await vi.waitFor(() => expect(site.connects()).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 20));

    listeners.online!();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(site.connects()).toHaveLength(1);
  });

  it('waits as long as Kirora asked before asking for a visitor token again', async () => {
    const site = inAppSite();
    const listeners: Record<string, () => void> = {};
    vi.stubGlobal('addEventListener', (name: string, listener: () => void) => {
      listeners[name] = listener;
    });
    const refuse = (headers?: Record<string, string>) =>
      site.held.set(
        '/visitors',
        Promise.resolve(new Response(null, { status: 503, headers })),
      );
    refuse();
    const kirora = visitorSite();
    clients.push(kirora);
    kirora.setTrackingConsent(true);
    await vi.waitFor(() => expect(visitorAsks(site)).toHaveLength(1));
    await aMoment();
    // The SDK's own wait is cut short; then Kirora asks for one.
    refuse({ 'retry-after': '60' });
    listeners.online!();
    await vi.waitFor(() => expect(visitorAsks(site)).toHaveLength(2));
    await aMoment();
    listeners.online!();
    await aMoment();
    expect(visitorAsks(site)).toHaveLength(2);
  });

  it('sends reports too large together in halves, and drops one too large alone', async () => {
    const site = inAppSite();
    const kirora = await signedIn(site);
    const answered = fetch;
    const taken: string[] = [];
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
      if (!url.endsWith('/in-app/reports')) {
        return answered(url, init);
      }
      const { reports } = JSON.parse(String(init.body)) as SentBody;
      const types = reports.map(({ type }) => type);
      if (types.includes('clicked')) {
        return Promise.resolve(new Response(null, { status: 413 }));
      }
      taken.push(...(types as string[]));
      return Promise.resolve(Response.json({ data: { reportIds: [] } }));
    });
    site.stream('delivery', signInModal());
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    await stepSettled();
    screen.drawn[0]!.handlers.activate('secure', [
      { type: 'dismiss' },
      { type: 'dismiss' },
    ]);
    screen.drawn[0]!.handlers.close(false);
    site.stream('delivery', signInModal({ messageId: 'msg_after' }));
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(2));
    screen.drawn[1]!.handlers.close(false);
    await vi.waitFor(() => expect(taken.at(-1)).toBe('dismissed'));
    expect(taken).not.toContain('clicked');
    kirora.destroy();
  });

  it('waits longer each time a stream drops just after connecting', async () => {
    const site = inAppSite();
    await signedIn(site);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      // As a proxy might: every stream ends as soon as Kirora says it's connected.
      let handled = 0;
      for (let tick = 0; tick < 40; tick++) {
        if (site.connects().length > handled) {
          handled = site.connects().length;
          site.stream('connected', {
            streamId: `str_${tick}`,
            serverTime: new Date().toISOString(),
          });
          site.endStream();
        }
        await vi.advanceTimersByTimeAsync(500);
      }
    } finally {
      vi.useRealTimers();
    }
    // 20 seconds: about 1, 2, 4 and 8 seconds apart, not every second or so.
    expect(site.connects().length).toBeLessThanOrEqual(6);
  });

  it('connects again when an error answer stalls before its body ends', async () => {
    const site = inAppSite();
    await signedIn(site);
    // The stream ends, and the reconnect's 503 never finishes arriving.
    site.connectStatuses = [new Response(new ReadableStream(), { status: 503 })];
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      site.endStream();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(site.connects()).toHaveLength(2);
      // Past the 30 seconds an answer may take, and the wait before trying again.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(site.connects()).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("takes the previous user's messages away when in-app is off for the next user", async () => {
    const site = inAppSite();
    const session = new Map<string, string>();
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => session.get(key) ?? null,
      setItem: (key: string, value: string) => session.set(key, value),
      removeItem: (key: string) => session.delete(key),
    });
    const kirora = await signedIn(site);
    site.stream('delivery', signInModal());
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));

    // Turned off for the workspace at a reconnect, before Bob signs in.
    site.connectStatuses = [
      Response.json({ error: { code: 'IN_APP_DISABLED' } }, { status: 403 }),
    ];
    site.endStream();
    await vi.waitFor(() => expect(site.connects()).toHaveLength(2), { timeout: 10_000 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await kirora.identify(tokenFor('bob'));
    await vi.waitFor(() => expect(screen.drawn[0]!.removed).toBe(true));
    kirora.destroy();
  }, 15_000);

  it("takes the previous user's messages away at once when another user signs in", async () => {
    const site = inAppSite();
    const kirora = await signedIn(site);
    site.stream('delivery', signInModal());
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));

    // Bob's events wait, e.g. on another tab: Alice's messages don't.
    const adopt = vi
      .spyOn(EventDelivery.prototype, 'adopt')
      .mockReturnValue(new Promise(() => undefined));
    try {
      void kirora.identify(tokenFor('bob'));
      await vi.waitFor(() => expect(screen.drawn[0]!.removed).toBe(true));
    } finally {
      adopt.mockRestore();
    }
    kirora.destroy();
  });

  it('takes the message off screen and closes the stream on logout()', async () => {
    const site = inAppSite();
    const kirora = await signedIn(site);
    site.stream('delivery', signInModal());
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));

    await kirora.logout();
    expect(screen.drawn[0]!.removed).toBe(true);
    expect(site.connects()[0]!.signal?.aborted).toBe(true);
    // Removed by signing out, not closed by the customer: nothing to report.
    expect(site.reports().map(({ type }) => type)).not.toContain('dismissed');
    kirora.destroy();
  });

  it('draws nothing when Kirora confirms a message after logout()', async () => {
    const site = inAppSite();
    let answer: ((confirmed: unknown) => void) | undefined;
    site.confirm = () => new Promise((resolve) => (answer = resolve));
    const kirora = await signedIn(site);
    site.stream('delivery', signInModal());
    await vi.waitFor(() => expect(answer).toBeDefined());

    await kirora.logout();
    answer!({ decision: 'show', serverTime: new Date().toISOString() });
    await aMoment();
    expect(screen.drawn).toHaveLength(0);
    kirora.destroy();
  });

  it('sends a stateVersion again only from ready, after the messages it describes', async () => {
    const site = inAppSite();
    const kirora = await signedIn(site);
    // Cut off before ready: the initial messages may not all have arrived.
    site.stream('reconnect', { delayMs: 10 });
    site.endStream();
    await vi.waitFor(() => expect(site.connects()).toHaveLength(2));
    expect(site.connects()[1]!.body).not.toHaveProperty('stateVersion');

    site.stream('connected', { streamId: 'str_2', serverTime: new Date().toISOString() });
    site.stream('ready', { stateVersion: 8 });
    site.stream('reconnect', { delayMs: 10 });
    site.endStream();
    await vi.waitFor(() => expect(site.connects()).toHaveLength(3));
    expect(site.connects()[2]!.body).toMatchObject({ stateVersion: 8 });
    kirora.destroy();
  });

  it('connects again when the user signs in again after Kirora refused their token', async () => {
    const site = inAppSite();
    site.connectStatuses = [401];
    const failures: string[] = [];
    const kirora = new Kirora({
      clientKey: 'kirora_pk_a',
      inApp: true,
      logLevel: 'none',
      onAuthenticationFailed: (reason) => failures.push(reason),
    });
    clients.push(kirora);
    await kirora.identify(tokenFor('alice'));
    await vi.waitFor(() => expect(failures).toEqual(['refused']));

    await kirora.identify(tokenFor('alice', 'fresh'));
    await vi.waitFor(() => expect(site.connects()).toHaveLength(2));
  });

  it("keeps a newer user's messages when an earlier logout() finishes", async () => {
    const site = inAppSite();
    const kirora = await signedIn(site);
    const leaving = kirora.logout();
    await kirora.identify(tokenFor('bob'));
    await leaving;
    await vi.waitFor(() => expect(site.connects()).toHaveLength(2));
    expect(site.connects()[1]!.signal?.aborted).toBe(false);
  });

  describe('inbox', () => {
    /** An inbox delivery (format 5.6), sent `minutesAgo`. */
    const entry = (
      id: string,
      minutesAgo: number,
      display: Record<string, unknown> = {},
    ) => ({
      delivery: {
        format: '1.0',
        messageId: `msg_${id}`,
        dispatchId: `dsp_${id}`,
        revision: 1,
        priority: 0,
        expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
        language: 'en',
        direction: 'ltr',
        display: {
          mode: 'inbox',
          title: `Message ${id}`,
          sentAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
          ...display,
        },
      },
      read: false,
      deletable: id === 'old',
    });
    /** Connected with the inbox: its entries follow, then `ready`. */
    const connectWith = (
      site: ReturnType<typeof inAppSite>,
      unreadCount: number,
      serverTime = new Date(),
      inboxNextCursor: string | null = null,
    ) =>
      site.stream('connected', {
        streamId: 'str_2',
        serverTime: serverTime.toISOString(),
        unchanged: false,
        unreadCount,
        inboxNextCursor,
        inbox: { settings: {}, theme: signInModal().theme },
      });

    it('keeps the inbox in step with the stream', async () => {
      const site = inAppSite();
      const kirora = await signedIn(site);
      const heard = vi.fn<InboxListener>();
      kirora.addInboxListener(heard);
      expect(heard).toHaveBeenLastCalledWith({
        unreadCount: 0,
        messages: [],
        hasMore: false,
      });

      connectWith(site, 2);
      site.stream('inbox', entry('old', 60));
      site.stream('inbox', entry('new', 5));
      site.stream('ready', { stateVersion: 1 });
      await vi.waitFor(() =>
        expect(kirora.getInboxMessages().map(({ title }) => title)).toEqual([
          'Message new',
          'Message old',
        ]),
      );
      // Delete is offered only where Kirora says the message may be deleted.
      expect(kirora.getInboxMessages().map(({ deletable }) => deletable)).toEqual([
        false,
        true,
      ]);

      // A new one is counted here; Kirora sends no count with it.
      site.stream('inbox', entry('later', 0));
      await vi.waitFor(() => expect(heard.mock.lastCall![0].unreadCount).toBe(3));

      // Read on another device: Kirora's count holds.
      site.stream('inboxState', { messageIds: ['msg_new'], read: true, unreadCount: 2 });
      await vi.waitFor(() => expect(heard.mock.lastCall![0].unreadCount).toBe(2));
      expect(
        kirora.getInboxMessages().find(({ title }) => title === 'Message new')!.read,
      ).toBe(true);

      // Recalled or deleted: gone.
      site.stream('inboxState', {
        messageIds: ['msg_old', 'msg_later'],
        deleted: true,
        unreadCount: 0,
      });
      await vi.waitFor(() =>
        expect(kirora.getInboxMessages().map(({ title }) => title)).toEqual([
          'Message new',
        ]),
      );

      // A reconnect's list replaces what was held: one deleted meanwhile is gone.
      connectWith(site, 0);
      site.stream('ready', { stateVersion: 2 });
      // After the reconnect delay.
      await vi.waitFor(() => expect(kirora.getInboxMessages()).toEqual([]), 5000);
      kirora.destroy();
    });

    it('opens the inbox once a user has signed in, unless that takes over 10 seconds', async () => {
      const { InApp } = await import('../src/in-app/in-app.js');
      const show = vi.spyOn(InApp.prototype, 'showInbox').mockReturnValue();
      for (const [seconds, opened] of [
        [9, [[true]]],
        [11, []],
      ] as const) {
        inAppSite();
        show.mockClear();
        let answer!: (token: string) => void;
        const kirora = new Kirora({
          clientKey: 'kirora_pk_a',
          logLevel: 'none',
          fetchUserToken: () => new Promise((resolve) => (answer = resolve)),
        });
        clients.push(kirora);
        const signingIn = kirora.identify();
        kirora.openInbox();
        const later = Date.now() + seconds * 1_000;
        const clock = vi.spyOn(Date, 'now').mockReturnValue(later);
        answer(tokenFor('alice'));
        await signingIn;
        await aMoment();
        clock.mockRestore();
        expect(show.mock.calls).toEqual(opened);
        kirora.destroy();
      }
      show.mockRestore();
    });

    it('marks messages read, reports the first read, and opens links as the panel does', async () => {
      const site = inAppSite();
      const handleDeepLink = vi.fn(() => true);
      const kirora = await signedIn(site, { handleDeepLink });
      connectWith(site, 1);
      site.stream(
        'inbox',
        entry('signin', 1, {
          actionUrl: 'https://shop.example/security',
          buttons: [{ title: 'Secure account', url: 'https://shop.example/lock' }],
        }),
      );
      // Read before, on this device or another: reading it again is no first read.
      site.stream('inbox', { ...entry('seen', 2), read: true });
      site.stream('ready', { stateVersion: 1 });
      await vi.waitFor(() => expect(kirora.getInboxMessages()).toHaveLength(2));
      await kirora.markInboxMessageRead('msg_seen', true);
      await kirora.markInboxMessageRead('msg_seen', false);
      await kirora.markInboxMessageRead('msg_seen', true);
      // Unread already: still not read before.
      await kirora.markInboxMessageRead('msg_signin', false);

      await kirora.markInboxMessageRead('msg_signin', true);
      await kirora.markInboxMessageRead('msg_signin', true);
      expect(
        site.sent.filter(({ path }) => path === '/inbox/msg_signin/read'),
      ).toHaveLength(3);
      expect(site.sent.at(-1)!.body).toEqual({ read: true });

      kirora.openInboxMessage('msg_signin', 'primary');
      expect(handleDeepLink).toHaveBeenCalledWith('https://shop.example/lock');
      await vi.waitFor(() =>
        expect(
          site.reports().map(({ type, componentId }) => [type, componentId]),
        ).toEqual([
          ['displayed', undefined],
          ['clicked', 'primary'],
        ]),
      );
      kirora.destroy();
    });

    it('takes a message away when it expires, and tells listeners', async () => {
      const site = inAppSite();
      const kirora = await signedIn(site);
      const heard = vi.fn<InboxListener>();
      kirora.addInboxListener(heard);
      connectWith(site, 2);
      const soon = entry('soon', 1);
      soon.delivery.expiresAt = new Date(Date.now() + 300).toISOString();
      site.stream('inbox', soon);
      site.stream('inbox', entry('later', 2));
      site.stream('ready', { stateVersion: 1 });
      await vi.waitFor(() => expect(heard.mock.lastCall![0].messages).toHaveLength(2));

      await vi.waitFor(() =>
        expect(heard.mock.lastCall![0]).toMatchObject({
          unreadCount: 1,
          messages: [{ title: 'Message later' }],
        }),
      );
      kirora.destroy();
    });

    it('undoes a failed read-all only where nobody has said otherwise since', async () => {
      const site = inAppSite();
      const kirora = await signedIn(site);
      connectWith(site, 2);
      site.stream('inbox', entry('a', 3));
      site.stream('inbox', entry('b', 2));
      site.stream('ready', { stateVersion: 1 });
      await vi.waitFor(() => expect(kirora.getInboxMessages()).toHaveLength(2));

      let fail!: () => void;
      site.held.set(
        '/inbox/read-all',
        new Promise((resolve) => {
          fail = () => resolve(new Response(null, { status: 503 }));
        }),
      );
      const marking = kirora.markAllInboxMessagesRead();
      // Meanwhile a new message, and a read on another device, which holds the count.
      site.stream('inbox', entry('c', 0));
      site.stream('inboxState', { messageIds: ['msg_a'], read: true, unreadCount: 2 });
      await vi.waitFor(() => expect(kirora.getInboxMessages()).toHaveLength(3));
      fail();
      await expect(marking).rejects.toThrow();

      const read = Object.fromEntries(
        kirora.getInboxMessages().map(({ title, read }) => [title, read]),
      );
      expect(read).toEqual({ 'Message a': true, 'Message b': false, 'Message c': false });
      const heard = vi.fn<InboxListener>();
      kirora.addInboxListener(heard);
      expect(heard.mock.lastCall![0].unreadCount).toBe(2);
      kirora.destroy();
    });

    it('lets a failed read undo nothing a later call changed', async () => {
      const site = inAppSite();
      const kirora = await signedIn(site);
      connectWith(site, 1);
      site.stream('inbox', entry('a', 1));
      site.stream('ready', { stateVersion: 1 });
      await vi.waitFor(() => expect(kirora.getInboxMessages()).toHaveLength(1));

      let fail!: () => void;
      site.held.set(
        '/inbox/msg_a/read',
        new Promise((resolve) => {
          fail = () => resolve(new Response(null, { status: 503 }));
        }),
      );
      const first = kirora.markInboxMessageRead('msg_a', true);
      const later = [
        kirora.markInboxMessageRead('msg_a', false),
        kirora.markInboxMessageRead('msg_a', true),
      ];
      fail();
      await expect(first).rejects.toThrow();
      // A change that fails doesn't stop the next.
      await Promise.all(later);

      expect(kirora.getInboxMessages()[0]!.read).toBe(true);
      const heard = vi.fn<InboxListener>();
      kirora.addInboxListener(heard);
      expect(heard.mock.lastCall![0].unreadCount).toBe(0);
      kirora.destroy();
    });

    it('takes the count from the later of two read calls', async () => {
      const site = inAppSite();
      const kirora = await signedIn(site);
      connectWith(site, 2);
      site.stream('inbox', entry('a', 2));
      site.stream('inbox', entry('b', 1));
      site.stream('ready', { stateVersion: 1 });
      await vi.waitFor(() => expect(kirora.getInboxMessages()).toHaveLength(2));
      const heard = vi.fn<InboxListener>();
      kirora.addInboxListener(heard);

      const answers: Array<() => void> = [];
      for (const [id, count] of [
        ['a', 1],
        ['b', 0],
      ] as const) {
        site.held.set(
          `/inbox/msg_${id}/read`,
          new Promise((resolve) => {
            answers.push(() => resolve(Response.json({ data: { unreadCount: count } })));
          }),
        );
      }
      const reads = [
        kirora.markInboxMessageRead('msg_a', true),
        kirora.markInboxMessageRead('msg_b', true),
      ];
      answers[0]!();
      await reads[0];
      answers[1]!();
      await reads[1];
      expect(heard.mock.lastCall![0].unreadCount).toBe(0);
      kirora.destroy();
    });

    it('goes back to what Kirora last took when changes made together are refused', async () => {
      const site = inAppSite();
      const kirora = await signedIn(site);
      connectWith(site, 1);
      site.stream('inbox', entry('a', 1));
      site.stream('ready', { stateVersion: 1 });
      await vi.waitFor(() => expect(kirora.getInboxMessages()).toHaveLength(1));
      const refuse: (() => void)[] = [];
      const refused = (path: string) =>
        site.held.set(
          path,
          new Promise((resolve) =>
            refuse.push(() => resolve(new Response(null, { status: 503 }))),
          ),
        );
      refused('/inbox/read-all');
      refused('/inbox/msg_a/read');
      const changes = [
        kirora.markAllInboxMessagesRead(),
        kirora.markInboxMessageRead('msg_a', true),
      ];
      for (const [index, change] of changes.entries()) {
        refuse[index]!();
        await expect(change).rejects.toThrow();
      }
      expect(kirora.getInboxMessages()[0]!.read).toBe(false);
      kirora.destroy();
    });

    it("takes Kirora's count with a new message, and counts itself without one", async () => {
      const site = inAppSite();
      const kirora = await signedIn(site);
      const counts: number[] = [];
      kirora.addInboxListener(({ unreadCount }) => counts.push(unreadCount));
      connectWith(site, 1);
      site.stream('inbox', entry('a', 1));
      site.stream('ready', { stateVersion: 1 });
      await vi.waitFor(() => expect(kirora.getInboxMessages()).toHaveLength(1));
      site.stream('inbox', { ...entry('b', 0), unreadCount: 7 });
      await vi.waitFor(() => expect(counts.at(-1)).toBe(7));
      site.stream('inbox', entry('c', 0));
      await vi.waitFor(() => expect(counts.at(-1)).toBe(8));
      kirora.destroy();
    });

    it('brings back a message Kirora refuses to delete, as another device left it', async () => {
      const site = inAppSite();
      const kirora = await signedIn(site);
      const counts: number[] = [];
      kirora.addInboxListener(({ unreadCount }) => counts.push(unreadCount));
      connectWith(site, 1);
      site.stream('inbox', entry('a', 1));
      site.stream('ready', { stateVersion: 1 });
      await vi.waitFor(() => expect(kirora.getInboxMessages()).toHaveLength(1));
      let refuse!: (response: Response) => void;
      site.held.set('/inbox/msg_a', new Promise((resolve) => (refuse = resolve)));
      const deleting = kirora.deleteInboxMessage('msg_a');
      await vi.waitFor(() => expect(site.held.size).toBe(0));
      expect(kirora.getInboxMessages()).toEqual([]);
      // Read on another device meanwhile.
      site.stream('inboxState', {
        messageIds: ['msg_a'],
        read: true,
        deleted: false,
        unreadCount: 5,
      });
      await vi.waitFor(() => expect(counts.at(-1)).toBe(5));
      refuse(new Response(null, { status: 409 }));
      await expect(deleting).rejects.toThrow();
      expect(kirora.getInboxMessages().map(({ read }) => read)).toEqual([true]);
      expect(counts.at(-1)).toBe(5);
      kirora.destroy();
    });

    it('brings a message back unread when its read and its deletion are both refused', async () => {
      const site = inAppSite();
      const kirora = await signedIn(site);
      const counts: number[] = [];
      kirora.addInboxListener(({ unreadCount }) => counts.push(unreadCount));
      for (const id of ['a', 'b']) {
        connectWith(site, 1);
        site.stream('inbox', entry(id, 1));
        site.stream('ready', { stateVersion: 1 });
        await vi.waitFor(() =>
          expect(kirora.getInboxMessages().map((message) => message.messageId)).toEqual([
            `msg_${id}`,
          ]),
        );
        const refuse: (() => void)[] = [];
        for (const path of [`/inbox/msg_${id}/read`, `/inbox/msg_${id}`]) {
          site.held.set(
            path,
            new Promise((resolve) =>
              refuse.push(() => resolve(new Response(null, { status: 409 }))),
            ),
          );
        }
        const changes = [
          kirora.markInboxMessageRead(`msg_${id}`, true),
          kirora.deleteInboxMessage(`msg_${id}`),
        ];
        for (const index of [0, 1]) {
          refuse[index]!();
          await expect(changes[index]).rejects.toThrow();
        }
        expect(kirora.getInboxMessages().map(({ read }) => read)).toEqual([false]);
        expect(counts.at(-1)).toBe(1);
      }
      kirora.destroy();
    });

    it('reads the messages of a page asked for before Mark all as read', async () => {
      const site = inAppSite();
      const kirora = await signedIn(site);
      connectWith(site, 2, new Date(), 'cur_1');
      site.stream('inbox', entry('new', 5));
      site.stream('ready', { stateVersion: 1 });
      await vi.waitFor(() => expect(kirora.getInboxMessages()).toHaveLength(1));
      let give: (response: Response) => void = () => undefined;
      site.held.set('/inbox', new Promise((resolve) => (give = resolve)));
      const fetched = kirora.fetchNextInboxPage();
      await vi.waitFor(() =>
        expect(site.sent.filter(({ path }) => path === '/inbox')).toHaveLength(1),
      );

      await kirora.markAllInboxMessagesRead();
      // Kirora answered the page as it was before.
      give(
        Response.json({
          data: [entry('older', 60)],
          meta: { pagination: { nextCursor: null } },
        }),
      );
      await fetched;
      expect(kirora.getInboxMessages().map(({ read }) => read)).toEqual([true, true]);
      kirora.destroy();
    });

    it('leaves a page unread when the Mark all as read that read it is refused', async () => {
      const site = inAppSite();
      const kirora = await signedIn(site);
      connectWith(site, 2, new Date(), 'cur_1');
      site.stream('inbox', entry('new', 5));
      site.stream('ready', { stateVersion: 1 });
      await vi.waitFor(() => expect(kirora.getInboxMessages()).toHaveLength(1));
      let give: (response: Response) => void = () => undefined;
      site.held.set('/inbox', new Promise((resolve) => (give = resolve)));
      const fetched = kirora.fetchNextInboxPage();
      await vi.waitFor(() =>
        expect(site.sent.filter(({ path }) => path === '/inbox')).toHaveLength(1),
      );
      let refuse!: (response: Response) => void;
      site.held.set('/inbox/read-all', new Promise((resolve) => (refuse = resolve)));
      const reading = kirora.markAllInboxMessagesRead();

      give(
        Response.json({
          data: [entry('older', 60)],
          meta: { pagination: { nextCursor: null } },
        }),
      );
      await fetched;
      refuse(new Response(null, { status: 500 }));
      await expect(reading).rejects.toThrow();
      expect(kirora.getInboxMessages().map(({ read }) => read)).toEqual([false, false]);
      kirora.destroy();
    });

    it("doesn't bring back a recalled message when its delete is refused", async () => {
      const site = inAppSite();
      const kirora = await signedIn(site);
      connectWith(site, 1);
      site.stream('inbox', entry('later', 5));
      site.stream('ready', { stateVersion: 1 });
      await vi.waitFor(() => expect(kirora.getInboxMessages()).toHaveLength(1));
      let refuse!: (response: Response) => void;
      site.held.set('/inbox/msg_later', new Promise((resolve) => (refuse = resolve)));
      const deleting = kirora.deleteInboxMessage('msg_later');
      site.stream('inboxState', {
        messageIds: ['msg_later'],
        deleted: true,
        unreadCount: 0,
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      refuse(new Response(null, { status: 500 }));
      await expect(deleting).rejects.toThrow();
      expect(kirora.getInboxMessages()).toEqual([]);
      kirora.destroy();
    });

    it("takes no change's count while another is unanswered, and undoes a refused read-all whole", async () => {
      const site = inAppSite();
      const kirora = await signedIn(site);
      // Five unread, two of them loaded.
      connectWith(site, 5, new Date(), 'cur_1');
      site.stream('inbox', entry('a', 2));
      site.stream('inbox', entry('b', 1));
      site.stream('ready', { stateVersion: 1 });
      await vi.waitFor(() => expect(kirora.getInboxMessages()).toHaveLength(2));
      const heard = vi.fn<InboxListener>();
      kirora.addInboxListener(heard);
      const count = () => heard.mock.lastCall![0].unreadCount;
      const hold = (path: string) => {
        let give!: (response: Response) => void;
        site.held.set(path, new Promise((resolve) => (give = resolve)));
        return give;
      };

      // A and B read together: A answers, then B is refused. Only A is read.
      const answerA = hold('/inbox/msg_a/read');
      const refuseB = hold('/inbox/msg_b/read');
      const readA = kirora.markInboxMessageRead('msg_a', true);
      const readB = kirora.markInboxMessageRead('msg_b', true);
      expect(count()).toBe(3);
      answerA(Response.json({ data: { unreadCount: 4 } }));
      await readA;
      refuseB(new Response(null, { status: 503 }));
      await expect(readB).rejects.toThrow();
      expect(count()).toBe(4);

      // Read, then unread while it's sent: the read answers, the unread is refused.
      const sentB = () =>
        site.sent.filter(({ path }) => path === '/inbox/msg_b/read').length;
      const answerRead = hold('/inbox/msg_b/read');
      const read = kirora.markInboxMessageRead('msg_b', true);
      await vi.waitFor(() => expect(sentB()).toBe(2));
      const refuseUnread = hold('/inbox/msg_b/read');
      const unread = kirora.markInboxMessageRead('msg_b', false);
      answerRead(Response.json({ data: { unreadCount: 3 } }));
      await read;
      refuseUnread(new Response(null, { status: 503 }));
      await expect(unread).rejects.toThrow();
      expect(count()).toBe(3);

      // Read-all refused: the three unread, two of them not loaded, all come back.
      site.held.set(
        '/inbox/read-all',
        Promise.resolve(new Response(null, { status: 503 })),
      );
      await expect(kirora.markAllInboxMessagesRead()).rejects.toThrow();
      expect(count()).toBe(3);

      // Refused after Kirora gave a count of its own: that count holds.
      const refuseAll = hold('/inbox/read-all');
      const all = kirora.markAllInboxMessagesRead();
      site.stream('inboxState', {
        messageIds: ['msg_x'],
        deleted: true,
        read: true,
        unreadCount: 2,
      });
      await aMoment();
      expect(count()).toBe(0);
      refuseAll(new Response(null, { status: 503 }));
      await expect(all).rejects.toThrow();
      expect(count()).toBe(2);
      kirora.destroy();
    });

    it('keeps a read made while the inbox reconnects', async () => {
      const site = inAppSite();
      const kirora = await signedIn(site);
      connectWith(site, 1);
      site.stream('inbox', entry('a', 1));
      site.stream('ready', { stateVersion: 1 });
      await vi.waitFor(() => expect(kirora.getInboxMessages()).toHaveLength(1));

      // A full connect starts; the customer reads the message before its entries end.
      connectWith(site, 1);
      await new Promise((resolve) => setTimeout(resolve, 20));
      site.held.set('/inbox/msg_a/read', Promise.resolve(Response.json({ data: {} })));
      await kirora.markInboxMessageRead('msg_a', true);
      site.stream('inbox', entry('a', 1));
      site.stream('ready', { stateVersion: 2 });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(kirora.getInboxMessages()[0]!.read).toBe(true);
      kirora.destroy();
    });

    it('leaves the inbox as Kirora sends it when an on-screen copy is recalled', async () => {
      const site = inAppSite();
      const kirora = await signedIn(site);
      const heard = vi.fn<InboxListener>();
      kirora.addInboxListener(heard);
      // Each connect repeats the recall, and the entry that stays, already counted.
      for (const stateVersion of [1, 2, 3]) {
        connectWith(site, 1);
        site.stream('recall', { dispatchId: 'dsp_both' });
        site.stream('inbox', entry('both', 1));
        site.stream('ready', { stateVersion });
        await aMoment();
        expect(heard.mock.lastCall![0]).toMatchObject({
          unreadCount: 1,
          messages: [{ messageId: 'msg_both' }],
        });
      }
      site.stream('recall', { dispatchId: 'dsp_both' });
      await aMoment();
      expect(kirora.getInboxMessages()).toHaveLength(1);
    });

    it("doesn't count an expiry twice when Kirora's count comes before its timer", async () => {
      const site = inAppSite();
      const kirora = await signedIn(site);
      connectWith(site, 2);
      const soon = entry('soon', 2);
      soon.delivery.expiresAt = new Date(Date.now() + 60_000).toISOString();
      site.stream('inbox', soon);
      site.stream('inbox', entry('kept', 1));
      site.stream('ready', { stateVersion: 1 });
      await vi.waitFor(() => expect(kirora.getInboxMessages()).toHaveLength(2));
      const heard = vi.fn<InboxListener>();
      kirora.addInboxListener(heard);
      // The timer of a tab in the background runs late.
      const later = Date.now() + 70_000;
      const clock = vi.spyOn(Date, 'now').mockReturnValue(later);
      site.stream('inbox', { ...entry('new', 0), unreadCount: 2 });
      await aMoment();
      clock.mockRestore();
      expect(heard.mock.lastCall![0].messages).toHaveLength(2);
      expect(heard.mock.lastCall![0].unreadCount).toBe(2);
    });

    it('counts right when a change is refused after Kirora gave a count', async () => {
      const site = inAppSite();
      const kirora = await signedIn(site);
      connectWith(site, 1);
      site.stream('inbox', entry('a', 1));
      site.stream('ready', { stateVersion: 1 });
      await vi.waitFor(() => expect(kirora.getInboxMessages()).toHaveLength(1));
      const heard = vi.fn<InboxListener>();
      kirora.addInboxListener(heard);
      const refuse: ((response: Response) => void)[] = [];
      const readAll = () => {
        site.held.set('/inbox/read-all', new Promise((resolve) => refuse.push(resolve)));
        return kirora.markAllInboxMessagesRead();
      };
      const first = readAll();
      await vi.waitFor(() => expect(site.held.size).toBe(0));
      site.stream('inbox', { ...entry('b', 0), unreadCount: 2 });
      await vi.waitFor(() => expect(kirora.getInboxMessages()).toHaveLength(2));
      const second = readAll();
      refuse.forEach((give) => give(new Response(null, { status: 503 })));
      await expect(first).rejects.toThrow();
      await expect(second).rejects.toThrow();
      expect(heard.mock.lastCall![0].unreadCount).toBe(2);
      expect(kirora.getInboxMessages().map(({ read }) => read)).toEqual([false, false]);
    });

    it('takes a delete as done when the message is already gone', async () => {
      const site = inAppSite();
      const kirora = await signedIn(site);
      connectWith(site, 1);
      site.stream('inbox', entry('a', 1));
      site.stream('ready', { stateVersion: 1 });
      await vi.waitFor(() => expect(kirora.getInboxMessages()).toHaveLength(1));
      site.held.set(
        '/inbox/msg_a',
        Promise.resolve(
          Response.json({ error: { code: 'NOT_FOUND', message: '' } }, { status: 404 }),
        ),
      );
      await kirora.deleteInboxMessage('msg_a');
      expect(kirora.getInboxMessages()).toEqual([]);
    });

    it('drops an older page asked for before a full connect', async () => {
      const site = inAppSite();
      const kirora = await signedIn(site);
      const connect = (stateVersion: number) => {
        connectWith(site, 0, new Date(), 'cur_1');
        site.stream('inbox', { ...entry('new', 1), read: true });
        site.stream('ready', { stateVersion });
      };
      connect(1);
      await vi.waitFor(() => expect(kirora.getInboxMessages()).toHaveLength(1));
      let answer!: (response: Response) => void;
      site.held.set('/inbox', new Promise((resolve) => (answer = resolve)));
      const fetching = kirora.fetchNextInboxPage();
      await vi.waitFor(() => expect(site.held.size).toBe(0));
      // Deleted on another device meanwhile; the newest are the same, and so the cursor.
      connect(2);
      await aMoment();
      answer(
        Response.json({
          data: [{ ...entry('older', 9), read: true }],
          meta: { pagination: { nextCursor: null } },
        }),
      );
      await fetching;
      expect(kirora.getInboxMessages().map(({ messageId }) => messageId)).toEqual([
        'msg_new',
      ]);
    });

    it('applies reads and deletions to entries still arriving at a reconnect', async () => {
      const site = inAppSite();
      const kirora = await signedIn(site);
      connectWith(site, 2);
      site.stream('inbox', entry('b', 2));
      site.stream('inbox', entry('c', 1));
      site.stream('inboxState', { messageIds: ['msg_b'], read: true, unreadCount: 1 });
      site.stream('inboxState', { messageIds: ['msg_c'], deleted: true, unreadCount: 0 });
      // Deleted before its own entry arrives.
      site.stream('inboxState', { messageIds: ['msg_d'], deleted: true, unreadCount: 0 });
      site.stream('inbox', entry('d', 3));
      site.stream('ready', { stateVersion: 1 });
      await vi.waitFor(() =>
        expect(kirora.getInboxMessages().map(({ title, read }) => [title, read])).toEqual(
          [['Message b', true]],
        ),
      );
      const heard = vi.fn<InboxListener>();
      kirora.addInboxListener(heard);
      expect(heard.mock.lastCall![0].unreadCount).toBe(0);
      kirora.destroy();
    });

    it('keeps a newer unread count than a read call answers with', async () => {
      const site = inAppSite();
      const kirora = await signedIn(site);
      connectWith(site, 1);
      site.stream('inbox', entry('a', 1));
      site.stream('ready', { stateVersion: 1 });
      await vi.waitFor(() => expect(kirora.getInboxMessages()).toHaveLength(1));
      const heard = vi.fn<InboxListener>();
      kirora.addInboxListener(heard);

      let answer!: () => void;
      site.held.set(
        '/inbox/msg_a/read',
        new Promise((resolve) => {
          answer = () => resolve(Response.json({ data: { unreadCount: 0 } }));
        }),
      );
      const reading = kirora.markInboxMessageRead('msg_a', true);
      // Another device marks it unread before this call's answer arrives.
      site.stream('inboxState', { messageIds: ['msg_a'], read: false, unreadCount: 1 });
      await vi.waitFor(() => expect(kirora.getInboxMessages()[0]!.read).toBe(false));
      answer();
      await reading;
      expect(heard.mock.lastCall![0].unreadCount).toBe(1);
      kirora.destroy();
    });

    it('counts nothing twice when a full connect follows an expiry', async () => {
      const site = inAppSite();
      const kirora = await signedIn(site);
      connectWith(site, 2);
      site.stream('inbox', entry('old', 2));
      site.stream('inbox', entry('kept', 1, {}));
      site.stream('ready', { stateVersion: 1 });
      await vi.waitFor(() => expect(kirora.getInboxMessages()).toHaveLength(2));

      // Connected again, by which time Kirora's clock is past the old entry's expiry: the
      // count it gives already leaves that entry out.
      const kept = entry('kept', 1);
      kept.delivery.expiresAt = new Date(Date.now() + 3 * 60 * 60_000).toISOString();
      connectWith(site, 1, new Date(Date.now() + 2 * 60 * 60_000));
      site.stream('inbox', kept);
      site.stream('ready', { stateVersion: 2 });
      await vi.waitFor(() =>
        expect(kirora.getInboxMessages().map(({ title }) => title)).toEqual([
          'Message kept',
        ]),
      );
      const heard = vi.fn<InboxListener>();
      kirora.addInboxListener(heard);
      expect(heard.mock.lastCall![0].unreadCount).toBe(1);
      kirora.destroy();
    });

    it("measures expiry on Kirora's clock, not the device's", async () => {
      const site = inAppSite();
      const session = new Map<string, string>();
      vi.stubGlobal('sessionStorage', {
        getItem: (key: string) => session.get(key) ?? null,
        setItem: (key: string, value: string) => session.set(key, value),
        removeItem: (key: string) => session.delete(key),
      });
      const kirora = await signedIn(site);
      // The device's clock is two hours ahead of Kirora's.
      connectWith(site, 1, new Date(Date.now() - 2 * 60 * 60_000));
      const valid = entry('valid', 1);
      valid.delivery.expiresAt = new Date(Date.now() - 60 * 60_000).toISOString();
      site.stream('inbox', valid);
      site.stream('ready', { stateVersion: 1 });
      await vi.waitFor(() => expect(kirora.getInboxMessages()).toHaveLength(1));
      kirora.destroy();

      // After a reload, before Kirora's time arrives, and after an unchanged connect.
      const reloaded = new Kirora({ clientKey: 'kirora_pk_a', logLevel: 'none' });
      clients.push(reloaded);
      const heard = vi.fn<InboxListener>();
      reloaded.addInboxListener(heard);
      await reloaded.identify(tokenFor('alice'));
      await vi.waitFor(() => expect(site.connects()).toHaveLength(2));
      expect(reloaded.getInboxMessages()).toHaveLength(1);
      // The site hears what was restored, as the SDK's own bell shows it.
      expect(heard.mock.lastCall![0].unreadCount).toBe(1);
      site.stream('connected', {
        streamId: 'str_3',
        serverTime: new Date(Date.now() - 2 * 60 * 60_000).toISOString(),
        unchanged: true,
        inbox: { settings: {}, theme: signInModal().theme },
      });
      site.stream('ready', { stateVersion: 1 });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(reloaded.getInboxMessages()).toHaveLength(1);
    });

    it('hands the site only links the SDK would open itself', async () => {
      const site = inAppSite();
      const kirora = await signedIn(site);
      connectWith(site, 1);
      site.stream(
        'inbox',
        entry('a', 1, {
          actionUrl: "javascript:fetch('//evil/'+document.cookie)",
          buttons: [
            { title: 'Bad', url: 'data:text/html,hi' },
            { title: 'Good', url: 'https://example.com/plans' },
          ],
        }),
      );
      site.stream('ready', { stateVersion: 1 });
      await vi.waitFor(() => expect(kirora.getInboxMessages()).toHaveLength(1));
      const [message] = kirora.getInboxMessages();
      expect(message!.actionUrl).toBeUndefined();
      // The secondary button isn't moved up to stand as the primary.
      expect(message!.buttons).toBeUndefined();
      site.stream(
        'inbox',
        entry('b', 2, {
          buttons: [
            { title: 'Good', url: 'https://example.com/plans' },
            { title: 'Bad', url: 'data:text/html,hi' },
          ],
        }),
      );
      await vi.waitFor(() => expect(kirora.getInboxMessages()).toHaveLength(2));
      expect(
        kirora.getInboxMessages().find(({ messageId }) => messageId === 'msg_b')!.buttons,
      ).toEqual([{ title: 'Good', url: 'https://example.com/plans' }]);
      kirora.destroy();
    });

    it('takes a deleted message away at once, and back if Kirora refuses', async () => {
      const site = inAppSite();
      const kirora = await signedIn(site);
      connectWith(site, 1);
      site.stream('inbox', entry('old', 1));
      site.stream('ready', { stateVersion: 1 });
      await vi.waitFor(() => expect(kirora.getInboxMessages()).toHaveLength(1));
      let refuse!: (response: Response) => void;
      site.held.set('/inbox/msg_old', new Promise((resolve) => (refuse = resolve)));
      const deleting = kirora.deleteInboxMessage('msg_old');
      expect(kirora.getInboxMessages()).toEqual([]);
      refuse(new Response(null, { status: 500 }));
      await expect(deleting).rejects.toThrow();
      expect(kirora.getInboxMessages().map(({ messageId }) => messageId)).toEqual([
        'msg_old',
      ]);
      kirora.destroy();
    });

    it('sends changes in the order made, and logout() lets them go first', async () => {
      const site = inAppSite();
      const kirora = await signedIn(site);
      connectWith(site, 1);
      site.stream('inbox', entry('a', 1));
      site.stream('ready', { stateVersion: 1 });
      await vi.waitFor(() => expect(kirora.getInboxMessages()).toHaveLength(1));
      let answer!: (response: Response) => void;
      site.held.set('/inbox/msg_a/read', new Promise((resolve) => (answer = resolve)));
      const reads = () =>
        site.sent
          .filter(({ path }) => path === '/inbox/msg_a/read')
          .map(({ body }) => (body as { read?: boolean }).read);

      const changes = [
        kirora.markInboxMessageRead('msg_a', true),
        kirora.markInboxMessageRead('msg_a', false),
      ];
      const signedOut = kirora.logout();
      await aMoment();
      expect(reads()).toEqual([true]);
      answer(Response.json({ data: { unreadCount: 0 } }));
      await Promise.all([...changes, signedOut]);
      expect(reads()).toEqual([true, false]);
    });

    it("makes a change called during an identify() before the next user's sign-in", async () => {
      const site = inAppSite();
      const kirora = await signedIn(site, {
        // Alice's new token never comes.
        fetchUserToken: () => new Promise(() => undefined),
      });
      connectWith(site, 1);
      site.stream('inbox', entry('a', 1));
      site.stream('ready', { stateVersion: 1 });
      await vi.waitFor(() => expect(kirora.getInboxMessages()).toHaveLength(1));

      void kirora.identify();
      const reading = kirora.markAllInboxMessagesRead();
      await kirora.identify(tokenFor('bob'));
      await reading;
      expect(
        site.sent
          .filter(({ path }) => path === '/inbox/read-all')
          .map(({ authorization }) => authorization),
      ).toEqual([`Bearer ${tokenFor('alice')}`]);
    });

    it('does not open an inbox that was closed while a sign-in was under way', async () => {
      const site = inAppSite();
      const kirora = await signedIn(site);
      const { inApp } = kirora as unknown as {
        inApp: { showInbox(open: boolean): void };
      };
      const show = vi.spyOn(inApp, 'showInbox');
      const signingIn = kirora.identify(tokenFor('alice'));
      kirora.openInbox();
      kirora.closeInbox();
      await signingIn;
      await aMoment();
      expect(show.mock.calls.map(([open]) => open)).toEqual([false]);
    });

    it('rejects a change it cannot make', async () => {
      const site = inAppSite();
      const signedOut = new Kirora({ clientKey: 'kirora_pk_a', logLevel: 'none' });
      clients.push(signedOut);
      await expect(signedOut.deleteInboxMessage('msg_a')).rejects.toThrow(KiroraError);
      await expect(signedOut.markAllInboxMessagesRead()).rejects.toThrow(KiroraError);

      const kirora = await signedIn(site);
      const heard = vi.fn<InboxListener>();
      kirora.addInboxListener(heard);
      connectWith(site, 2);
      // Connected, but the list hasn't arrived: read-all could touch unseen messages.
      await vi.waitFor(() => expect(heard.mock.lastCall?.[0].unreadCount).toBe(2));
      await expect(kirora.markAllInboxMessagesRead()).rejects.toThrow(KiroraError);
      expect(site.sent.some(({ path }) => path === '/inbox/read-all')).toBe(false);
      site.stream('ready', { stateVersion: 1 });
      // After the reconnect delay.
      await vi.waitFor(() => expect(kirora.getInboxMessages()).toEqual([]), 5000);
      await expect(kirora.markInboxMessageRead('msg_unknown', true)).rejects.toThrow(
        KiroraError,
      );
      kirora.destroy();
    });

    it('forgets the inbox on logout()', async () => {
      const site = inAppSite();
      const kirora = await signedIn(site);
      connectWith(site, 1);
      site.stream('inbox', entry('signin', 1));
      site.stream('ready', { stateVersion: 1 });
      await vi.waitFor(() => expect(kirora.getInboxMessages()).toHaveLength(1));
      const heard = vi.fn();
      kirora.addInboxListener(heard);

      await kirora.logout();
      expect(kirora.getInboxMessages()).toEqual([]);
      expect(heard).toHaveBeenLastCalledWith({
        unreadCount: 0,
        messages: [],
        hasMore: false,
      });
    });

    it('empties the inbox when the workspace turns in-app messages off', async () => {
      const site = inAppSite();
      const kirora = await signedIn(site);
      connectWith(site, 1);
      site.stream('inbox', entry('a', 1));
      site.stream('ready', { stateVersion: 1 });
      await vi.waitFor(() => expect(kirora.getInboxMessages()).toHaveLength(1));
      const heard = vi.fn<InboxListener>();
      kirora.addInboxListener(heard);

      site.connectStatuses = [
        Response.json({ error: { code: 'IN_APP_DISABLED' } }, { status: 403 }),
      ];
      site.endStream();
      // After the reconnect delay.
      await vi.waitFor(() => expect(kirora.getInboxMessages()).toEqual([]), 5000);
      expect(heard.mock.lastCall![0]).toEqual({
        unreadCount: 0,
        messages: [],
        hasMore: false,
      });
      kirora.destroy();
    });

    it("makes an inbox change only once the sign-in called before it is done, never on the last user's inbox", async () => {
      const site = inAppSite();
      let giveToken: (token: string) => void = () => undefined;
      const kirora = await signedIn(site, {
        fetchUserToken: () => new Promise<string>((resolve) => (giveToken = resolve)),
      });
      connectWith(site, 1);
      site.stream('inbox', entry('a', 1));
      site.stream('ready', { stateVersion: 1 });
      await vi.waitFor(() => expect(kirora.getInboxMessages()).toHaveLength(1));

      // Bob signs in, his token still coming: nothing is marked on Alice's inbox.
      const signingIn = kirora.identify();
      const reading = kirora.markInboxMessageRead('msg_a', true);
      const settled = vi.fn();
      reading.then(settled, settled);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(settled).not.toHaveBeenCalled();
      expect(kirora.getInboxMessages()[0]!.read).toBe(false);
      giveToken(tokenFor('bob'));
      await signingIn;
      // Bob's inbox hasn't loaded: the change is refused, and Kirora isn't asked.
      await expect(reading).rejects.toThrow('not loaded');
      expect(site.sent.filter(({ path }) => path.startsWith('/inbox/'))).toHaveLength(0);
      kirora.destroy();
    });

    it('loads older messages a page at a time, keeping the count and what changed meanwhile', async () => {
      const site = inAppSite();
      const kirora = await signedIn(site);
      const heard = vi.fn<InboxListener>();
      kirora.addInboxListener(heard);
      const titles = () => kirora.getInboxMessages().map(({ title }) => title);
      const pages = () => site.sent.filter(({ path }) => path === '/inbox');
      let answer: (response: Response) => void = () => undefined;
      const page = (entries: unknown[], nextCursor: string | null) => {
        site.held.set('/inbox', new Promise((resolve) => (answer = resolve)));
        return () =>
          answer(Response.json({ data: entries, meta: { pagination: { nextCursor } } }));
      };

      // The newest only, and the whole inbox's count.
      connectWith(site, 5, new Date(), 'cur_1');
      site.stream('inbox', entry('new', 5));
      site.stream('ready', { stateVersion: 1 });
      await vi.waitFor(() =>
        expect(heard.mock.lastCall![0]).toMatchObject({ unreadCount: 5, hasMore: true }),
      );

      // While the page comes, one of its messages is deleted on another device and
      // another is read: the page doesn't bring them back as they were.
      const give = page(
        [entry('older', 60), entry('deleted', 70), entry('readElsewhere', 80)],
        'cur_2',
      );
      const fetched = kirora.fetchNextInboxPage();
      // A second call waits for the same page.
      const again = kirora.fetchNextInboxPage();
      await vi.waitFor(() => expect(pages()).toHaveLength(1));
      expect(pages()[0]!.query).toBe('?limit=50&cursor=cur_1');
      site.stream('inboxState', {
        messageIds: ['msg_deleted'],
        deleted: true,
        unreadCount: 4,
      });
      site.stream('inboxState', {
        messageIds: ['msg_readElsewhere'],
        read: true,
        unreadCount: 3,
      });
      await vi.waitFor(() => expect(heard.mock.lastCall![0].unreadCount).toBe(3));
      give();
      await Promise.all([fetched, again]);
      expect(titles()).toEqual(['Message new', 'Message older', 'Message readElsewhere']);
      expect(kirora.getInboxMessages()[2]!.read).toBe(true);
      // Kirora's count already had them.
      expect(heard.mock.lastCall![0]).toMatchObject({ unreadCount: 3, hasMore: true });

      // The last page: then nothing more is asked.
      const last = page([entry('oldest', 90)], null);
      const fetchedLast = kirora.fetchNextInboxPage();
      await vi.waitFor(() => expect(pages()).toHaveLength(2));
      expect(pages()[1]!.query).toBe('?limit=50&cursor=cur_2');
      last();
      await fetchedLast;
      expect(heard.mock.lastCall![0].hasMore).toBe(false);
      await kirora.fetchNextInboxPage();
      expect(pages()).toHaveLength(2);

      // A full Connect gives the newest again; a page asked for before it is dropped.
      connectWith(site, 3, new Date(), 'cur_3');
      site.stream('inbox', entry('new', 5));
      site.stream('ready', { stateVersion: 2 });
      await vi.waitFor(() => expect(titles()).toEqual(['Message new']));
      const stale = page([entry('older', 60)], null);
      const fetchedStale = kirora.fetchNextInboxPage();
      await vi.waitFor(() => expect(pages()).toHaveLength(3));
      connectWith(site, 3, new Date(), 'cur_4');
      site.stream('inbox', entry('new', 5));
      site.stream('ready', { stateVersion: 3 });
      await vi.waitFor(() => expect(heard.mock.lastCall![0].hasMore).toBe(true));
      stale();
      await fetchedStale;
      expect(titles()).toEqual(['Message new']);
      kirora.destroy();
    });

    it("keeps an inbox theme's valid values and drops the rest, saying which", () => {
      const log = vi.fn<(level: string, message: string) => void>();
      const theme = checkInboxTheme(
        {
          colors: {
            accent: '#0a7',
            text: { light: '#111111', dark: '#EEEEEE' },
            link: 'red',
          },
          fontFamily: 'Inter',
          baseFontSize: 30,
          borderRadius: 12,
          panelWidth: 480,
          shadow: 'huge',
          mode: 'dark',
          colour: '#000',
        },
        log,
      );
      expect(theme).toEqual({
        // #rgb is written out, as the theme's tints need.
        colors: {
          accent: { light: '#00aa77', dark: '#00aa77' },
          text: { light: '#111111', dark: '#EEEEEE' },
        },
        fontFamily: 'Inter',
        borderRadius: 12,
        panelWidth: 480,
        mode: 'dark',
      });
      expect(log.mock.calls.map(([, message]) => message)).toEqual([
        "inboxTheme: colors.link isn't valid, so it's ignored",
        "inboxTheme: baseFontSize isn't valid, so it's ignored",
        "inboxTheme: shadow isn't valid, so it's ignored",
        "inboxTheme: colour isn't valid, so it's ignored",
      ]);
      // Kept apart from a mode left out, which follows `colorScheme`.
      expect(checkInboxTheme({ mode: 'system' }, log)?.mode).toBe('system');
      expect(checkInboxTheme({ shadow: 'none' }, log)?.mode).toBeUndefined();
      expect(checkInboxTheme(undefined, log)).toBeUndefined();
      expect(checkInboxTheme('dark', log)).toBeUndefined();
    });
  });

  describe('whoever uses the browser', () => {
    it('keeps the stream of a user who signs in again during logout()', async () => {
      const site = inAppSite();
      const kirora = await signedIn(site);
      const leaving = kirora.logout();
      await kirora.identify(tokenFor('alice', 'fresh'));
      await leaving;
      await aMoment();
      expect(site.connects().at(-1)!.signal?.aborted).toBe(false);
      kirora.destroy();
    });

    it('makes no visitor of someone who is signing in', async () => {
      const site = inAppSite();
      const before = visitorSite();
      const { namespace } = (before as unknown as { api: { namespace: string } }).api;
      before.destroy();
      localStorage.setItem(`kirora:tracking-consent:${namespace}`, 'granted');
      const kirora = new Kirora({
        clientKey: 'kirora_pk_a',
        logLevel: 'none',
        inApp: { visitors: true },
        // The site's own server takes a moment.
        fetchUserToken: () => aMoment().then(() => tokenFor('alice')),
      });
      clients.push(kirora);
      await kirora.identify();
      await vi.waitFor(() => expect(site.connects()).toHaveLength(1));
      await aMoment();
      expect(visitorAsks(site)).toHaveLength(0);
      expect(site.connects()[0]!.authorization).toMatch(/^Bearer /);
    });

    it('asks for one visitor token at a time, and again after a failure', async () => {
      const site = inAppSite();
      let answer!: (response: Response) => void;
      site.held.set('/visitors', new Promise((resolve) => (answer = resolve)));
      const kirora = visitorSite();
      clients.push(kirora);
      kirora.setTrackingConsent(true);
      await vi.waitFor(() => expect(visitorAsks(site)).toHaveLength(1));
      kirora.setTrackingConsent(true);
      await aMoment();
      expect(visitorAsks(site)).toHaveLength(1);

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        answer(new Response(null, { status: 503 }));
        await vi.advanceTimersByTimeAsync(60_000);
      } finally {
        vi.useRealTimers();
      }
      await vi.waitFor(() => expect(site.connects()).toHaveLength(1));
      expect(visitorAsks(site)).toHaveLength(2);
    });

    it('has no inbox for a visitor, and asks Kirora for none', async () => {
      const site = inAppSite();
      const kirora = visitorSite();
      clients.push(kirora);
      kirora.setTrackingConsent(true);
      await vi.waitFor(() => expect(site.connects()).toHaveLength(1));
      // Even if Kirora's answer has one.
      site.stream('connected', {
        streamId: 'str_1',
        serverTime: new Date().toISOString(),
        unchanged: false,
        unreadCount: 1,
        inboxNextCursor: 'cur_1',
        inbox: { settings: {}, theme: signInModal().theme },
      });
      site.stream('ready', { stateVersion: 1 });
      await aMoment();
      await kirora.fetchNextInboxPage().catch(() => undefined);
      await kirora.markAllInboxMessagesRead().catch(() => undefined);
      await kirora.markInboxMessageRead('msg_a', true).catch(() => undefined);
      expect(site.sent.filter(({ path }) => path.startsWith('/inbox'))).toHaveLength(0);
      expect(kirora.getInboxMessages()).toEqual([]);
    });

    it('goes on asking for a token when fetchUserToken fails, and the stream comes back', async () => {
      const site = inAppSite();
      let fails = false;
      const fetchUserToken = vi.fn(() =>
        fails ? Promise.reject(new Error('offline')) : Promise.resolve(tokenFor('alice')),
      );
      const kirora = await signedIn(site, { fetchUserToken });
      fails = true;
      site.connectStatuses.push(401);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        site.endStream();
        await vi.advanceTimersByTimeAsync(5_000);
        expect(fetchUserToken).toHaveBeenCalled();
        fails = false;
        await vi.advanceTimersByTimeAsync(30_000);
        // The first, the one refused, and the one that's open now.
        expect(site.connects()).toHaveLength(3);
        expect(site.connects()[2]!.signal?.aborted).toBe(false);
      } finally {
        vi.useRealTimers();
      }
      kirora.destroy();
    });
  });

  describe('in several tabs', () => {
    /** Two tabs of one site, signed in as the same user: the first holds the stream. */
    async function twoTabs() {
      const site = inAppSite();
      vi.stubGlobal('navigator', { onLine: true, locks: fakeLocks() });
      const first = await signedIn(site);
      return { site, first, open: () => openTab() };
    }
    async function openTab() {
      const kirora = new Kirora({ clientKey: 'kirora_pk_a', logLevel: 'none' });
      clients.push(kirora);
      await kirora.identify(tokenFor('alice'));
      return kirora;
    }

    it('tries again at once from a tab without the stream', async () => {
      const { site, open } = await twoTabs();
      const second = await open();
      site.connectStatuses.push(503);
      const connects = site.connects().length;
      site.endStream();
      await vi.waitFor(() => expect(site.connects()).toHaveLength(connects + 1), 4000);
      await aMoment();
      // The panel's Try again: the next wait would be 2 seconds or more.
      const { session } = (
        second as unknown as {
          inApp: { inApp: { session: { inbox: { retry(): void } } } };
        }
      ).inApp.inApp;
      session.inbox.retry();
      await vi.waitFor(() => expect(site.connects()).toHaveLength(connects + 2), 500);
    });

    it("hands a visitor over once, leaving a newer visitor's token alone", async () => {
      const token = (vid: string) => `h.${btoa(JSON.stringify({ vid }))}.s`;
      const site = inAppSite();
      vi.stubGlobal('navigator', { onLine: true, locks: fakeLocks() });
      const open = () => {
        const kirora = new Kirora({ clientKey: 'kirora_pk_a', logLevel: 'none' });
        clients.push(kirora);
        return kirora;
      };
      const first = open();
      const { namespace } = (first as unknown as { api: { namespace: string } }).api;
      const key = `kirora:visitor:${namespace}`;
      localStorage.setItem(key, token('one'));
      const connected = () =>
        site.stream('connected', {
          streamId: 'str_1',
          serverTime: new Date().toISOString(),
          unchanged: false,
        });
      await first.identify(tokenFor('alice'));
      await vi.waitFor(() => expect(site.connects()).toHaveLength(1));
      const second = open();
      await second.identify(tokenFor('alice'));
      connected();
      await vi.waitFor(() => expect(localStorage.getItem(key)).toBeNull());
      expect(site.connects()[0]!.body.visitorToken).toBe(token('one'));

      // The first tab signs out and is someone new; the second takes the stream.
      await first.logout();
      localStorage.setItem(key, token('two'));
      site.endStream();
      await vi.waitFor(() => expect(site.connects()).toHaveLength(2));
      connected();
      await aMoment();
      expect(site.connects()[1]!.body.visitorToken).toBeUndefined();
      expect(localStorage.getItem(key)).toBe(token('two'));
      localStorage.removeItem(key);
    });

    it('forgets who the visitor was at a sign-out before the in-app code loads', async () => {
      inAppSite();
      const kirora = new Kirora({ clientKey: 'kirora_pk_a', logLevel: 'none' });
      clients.push(kirora);
      const inside = kirora as unknown as {
        api: { namespace: string };
        inApp: { load(): void };
      };
      const key = `kirora:visitor:${inside.api.namespace}`;
      localStorage.setItem(key, 'h.e30.s');
      inside.inApp.load = () => undefined;
      await kirora.identify(tokenFor('alice'));
      await kirora.logout();
      expect(localStorage.getItem(key)).toBeNull();
    });

    it('takes a recalled message off the screen of every tab', async () => {
      const { site, open } = await twoTabs();
      const second = await open();
      // Shown on demand: only the tab that asked has it, not the one with the stream.
      site.held.set(
        '/in-app/show',
        Promise.resolve(
          Response.json({
            data: {
              decision: 'show',
              delivery: signInModal(),
              serverTime: new Date().toISOString(),
            },
          }),
        ),
      );
      await second.showMessage('cmp_1');
      await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
      site.stream('recall', { dispatchId: 'dsp_signin' });
      await vi.waitFor(() => expect(screen.drawn[0]!.removed).toBe(true));
    });

    it('gives a tab opened while the stream is down the messages held, once it is back', async () => {
      const { site, open } = await twoTabs();
      site.stream(
        'delivery',
        signInModal({ pageRules: { include: [{ platform: 'web', value: '/later' }] } }),
      );
      site.stream('ready', { stateVersion: 1 });
      await aMoment();
      site.connectStatuses.push(503);
      site.endStream();
      await aMoment();
      const second = await open();
      const heldBy = (kirora: KiroraClient) =>
        (
          kirora as unknown as {
            inApp: { inApp?: { session?: { held: Map<string, unknown> } } };
          }
        ).inApp.inApp?.session?.held.size;
      await vi.waitFor(() => expect(site.connects()).toHaveLength(3), { timeout: 8_000 });
      site.stream('connected', {
        streamId: 'str_2',
        serverTime: new Date().toISOString(),
        unchanged: true,
      });
      site.stream('ready', { stateVersion: 1 });
      await vi.waitFor(() => expect(heldBy(second)).toBe(1));
    }, 10_000);
  });

  it('takes no name every object has for an answered question', async () => {
    const site = inAppSite();
    const kirora = await signedIn(site);
    site.stream('delivery', twoSteps());
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    screen.drawn[0]!.handlers.activate('next', [
      {
        type: 'goToStep',
        stepId: 'second',
        branches: [
          { when: { questionId: 'constructor', operator: 'exists' }, stepId: 'last' },
        ],
      },
    ]);
    expect(screen.drawn[0]!.steps).toEqual(['second']);
    kirora.destroy();
  });

  it("reports the first step's view with displayed, not before anyone saw it", async () => {
    const site = inAppSite();
    const kirora = await signedIn(site);
    const types = () => site.reports().map(({ type }) => type);
    site.stream('delivery', twoSteps());
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    // Further down the page, for longer than a display takes to count.
    screen.drawn[0]!.handlers.inView(false);
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect(types()).toEqual([]);

    screen.drawn[0]!.handlers.inView(true);
    await vi.waitFor(() => expect(types()).toEqual(['displayed', 'stepViewed']), 3_000);
    expect(site.reports()[1]).toMatchObject({ stepId: 'first' });
    kirora.destroy();
  });

  it('says dismissed once, however often a message is closed', async () => {
    const site = inAppSite();
    const kirora = await signedIn(site);
    site.stream('delivery', signInModal());
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    const { handlers } = screen.drawn[0]!;
    handlers.inView(true);
    handlers.close(false);
    handlers.close(false);
    handlers.htmlFailed();
    await aMoment();
    const types = site.reports().map(({ type }) => type);
    expect(types.filter((type) => type === 'dismissed')).toHaveLength(1);
    expect(types).not.toContain('failed');
    kirora.destroy();
  });

  it('tells Kirora of 200 placements at most, and of a very long address without its query', async () => {
    const site = inAppSite();
    const names = Array.from({ length: 250 }, (_, index) => `product_${index}`);
    vi.stubGlobal('document', {
      ...document,
      querySelectorAll: () =>
        names.map((kiroraPlacement) => ({ dataset: { kiroraPlacement } })),
    });
    location.search = `?q=${'x'.repeat(3_000)}`;
    location.href = `https://shop.example/${location.search}`;
    const kirora = visitorSite();
    clients.push(kirora);
    kirora.setTrackingConsent(true);
    await vi.waitFor(() => expect(site.connects()).toHaveLength(1));
    const { sdk, visit } = site.connects()[0]!.body as unknown as {
      sdk: { placements: string[] };
      visit: { url: string };
    };
    expect(sdk.placements).toHaveLength(200);
    expect(visit.url).toBe('https://shop.example/');
  });

  it("takes only its own parameter out of the page's address", async () => {
    const site = inAppSite();
    location.search = '?q=a%20b&kirora_message=cmp_1&flag';
    const replaceState = vi.fn();
    vi.stubGlobal('history', { pushState: () => undefined, replaceState });
    const kirora = await signedIn(site);
    expect(replaceState).toHaveBeenCalledWith(
      undefined,
      '',
      'https://shop.example/?q=a%20b&flag',
    );
    kirora.destroy();
  });

  it('keeps a snooze after a reload, whatever the tracking consent', async () => {
    const site = inAppSite();
    const kirora = await signedIn(site);
    kirora.setTrackingConsent(false);
    site.stream('delivery', signInModal());
    await vi.waitFor(() => expect(screen.drawn).toHaveLength(1));
    screen.drawn[0]!.handlers.activate('later', [{ type: 'snooze', ms: 3_600_000 }]);
    await aMoment();
    kirora.destroy();

    const reloaded = await signedIn(site);
    site.stream('delivery', signInModal());
    await aMoment();
    expect(screen.drawn).toHaveLength(1);
    reloaded.destroy();
  });
});
