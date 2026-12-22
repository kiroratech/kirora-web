// Kirora's own inbox button and panel (Message Format clause 5.6, Template clause 5.3):
// the button inside the element marked `data-kirora-inbox` or floating in a corner, with
// the unread count, and the panel it opens with the customer's messages.

import type { InboxEntry, InboxSettings } from './delivery.js';
import {
  ALERT,
  REDUCED_MOTION_MS,
  prefersReducedMotion,
  colorVariables,
  contrast,
  COVER_STYLE,
  CROSS,
  ENTER_EASING,
  font,
  h,
  VISUALLY_HIDDEN,
  interactive,
  isNarrow,
  paintIn,
  SHADOWS,
  svg,
  tintOnInteraction,
  TRANSITION_MS,
  type Style,
} from './dom.js';
import { focusWithoutScrolling, trapTab } from './focus.js';
import type { Inbox } from './inbox.js';
import type { InboxTheme } from './inbox-theme.js';
import { watchDocument } from './placements.js';
import { sentOn, sentWhen } from './sent-when.js';
import type { Log } from '../utils/log.js';

/** The element a site marks for Kirora's button. */
const SLOT = '[data-kirora-inbox]';
/** Where a site places the inbox list in its own page. */
const LIST = '[data-kirora-inbox-list]';
const BELL = 'M6 9a6 6 0 0 1 12 0c0 6 2.5 7 2.5 7h-17S6 15 6 9M10 20a2.2 2.2 0 0 0 4 0';
const ENVELOPE =
  'M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1zm17 1-9 7-9-7';
const MORE = 'M5 12h.01M12 12h.01M19 12h.01';

/** Words of the SDK's own, where the workspace's settings have none (template 5.3). */
const DEFAULT_LABELS = {
  title: 'Inbox',
  emptyTitle: 'No messages yet',
  emptyText: 'Messages you receive will appear here.',
  markAllAsRead: 'Mark all as read',
  close: 'Close',
  delete: 'Delete',
  /** An unread message's title, for assistive technology. */
  unreadMessage: 'Unread: {title}',
  unreadCount: '{count} unread',
  markAsRead: 'Mark as read',
  markAsUnread: 'Mark as unread',
  messageOptions: 'Options for {title}',
  loading: 'Loading messages',
  loadFailedTitle: "Couldn't load messages",
  loadFailedText: 'Check your connection and try again.',
  tryAgain: 'Try again',
  changeFailed: 'Couldn’t save that change. Try again.',
  offline: "You're offline. These are your saved messages.",
};

/**
 * How the inbox looks until Kirora has answered: a list or a panel asked for already says
 * that it's loading, or can't. Kirora's own default colours.
 */
const INITIAL_SETTINGS: InboxSettings = {
  icon: 'bell',
  position: 'inline',
  unreadIndicatorColor: 'accent',
  showUnreadCount: true,
  theme: {
    colors: {
      background: { light: '#FFFFFF', dark: '#111827' },
      text: { light: '#111827', dark: '#FFFFFF' },
      accent: { light: '#1F2937', dark: '#FFFFFF' },
      buttonText: { light: '#FFFFFF', dark: '#111827' },
      error: { light: '#B42318', dark: '#FDA29B' },
    },
    baseFontSize: 16,
    borderRadius: 12,
  },
};

/** Up to this wide and high; the whole screen below 640 (as a fullscreen message, 5.3). */
const PANEL_WIDTH = 420;
const PANEL_HEIGHT = 660;
/** The loading rows wait this long, so a quick load doesn't flash them. */
const LOADING_AFTER_MS = 300;
/** A stream down this long is the customer offline, not a brief reconnect. */
const OFFLINE_AFTER_MS = 5_000;
/** How long the note that a change wasn't saved shows. */
const CHANGE_FAILED_MS = 5_000;
/** An open list is drawn again this often, so "5 min" becomes "6 min". */
const CLOCK_MS = 60_000;

type Translations = Record<string, string> | undefined;

/** The page's language, then the browser's, as asked for words; `language` is them all. */
function pageLanguage(): { languages: string[]; language: string } {
  const languages = [document.documentElement.lang, ...navigator.languages];
  return { languages, language: languages.join() };
}

/** Words in the page's language, or the nearest one given, or the SDK's own. */
function translate(byLanguage: Translations, own: string): string {
  if (!byLanguage) {
    return own;
  }
  for (const language of pageLanguage().languages) {
    if (!language) {
      continue;
    }
    const lower = language.toLowerCase();
    const match =
      Object.keys(byLanguage).find((key) => key.toLowerCase() === lower) ??
      Object.keys(byLanguage).find((key) => key.toLowerCase() === lower.split('-')[0]);
    if (match) {
      return byLanguage[match]!;
    }
  }
  return byLanguage.en ?? own;
}

/** A decorative image, faintly filled until it loads, gone if it can't. */
function decorativeImage(src: string, style: Style): HTMLElement {
  const image = h(
    'img',
    {
      'border-radius': '10px',
      background: 'var(--k-text-8)',
      'object-fit': 'cover',
      ...style,
    },
    { src, alt: '' },
  );
  image.addEventListener('error', () => image.remove(), { once: true });
  return image;
}

/** An inbox colour as CSS: a hex, or the look's colour, its soft or muted shade if unset. */
const inboxColor = (name: string) =>
  name.startsWith('#')
    ? name
    : `var(--k-${name}${
        {
          accentSoft: ',var(--k-accent-12)',
          mutedText: ',var(--k-text-65)',
          divider: ',var(--k-text-15)',
        }[name] ?? ''
      })`;

/** A closed shadow root on the page, holding the button or the panel. */
type Layer = { host: HTMLElement; shadow: ShadowRoot; root: HTMLElement };

export class InboxView {
  /** The button's layer: in the site's element, or floating in a corner. */
  private buttonLayer: Layer | undefined;
  /** The panel's layer: above everything, even a message on screen, while open. */
  private panelLayer: Layer | undefined;
  private panelStops: (() => void)[] = [];
  private button: HTMLElement | undefined;
  private badge: HTMLElement | undefined;
  private panel: HTMLElement | undefined;
  private list: HTMLElement | undefined;
  private readAll: HTMLElement | undefined;
  private closeButton: HTMLElement | undefined;
  private heading: HTMLElement | undefined;
  private open = false;
  /** What had focus as the panel opened, to give it back. */
  private focusBefore: HTMLElement | null = null;
  /** The settings and page language the open panel's words and corners were drawn for. */
  private drawnFor: { settings: InboxSettings; language: string } | undefined;
  /** The notes shown last, by what they say: kept, so none is announced again. */
  private notes = new Map<string, HTMLElement>();
  /** Where the button is drawn: an element of the site's, or none when floating. */
  private slot: Element | undefined;
  /** The position and icon the button was drawn with. */
  private drawnAs: string | undefined;
  private stopWatching: (() => void) | undefined;
  private destroyed = false;
  /** Dark mode, read once something is drawn. */
  private darkMode: MediaQueryList | undefined;
  private readonly stops: (() => void)[] = [];
  /** A message's options, while open. */
  private menu: { element: HTMLElement; opener: HTMLElement } | undefined;
  /**
   * Each message's row as drawn, by its id, with what it was drawn from: kept while that
   * stays the same, so an open menu stays open and a picture isn't drawn again.
   */
  private rows = new Map<string, { drawnFrom: string; item: HTMLElement }>();
  /** Redraws the panel when the loading rows, the offline note or new times are due. */
  private statusTimer: ReturnType<typeof setTimeout> | undefined;
  private openedAt = 0;
  /** When a change made here failed, for a note that it wasn't saved. */
  private failedAt = 0;
  private failedTimer: ReturnType<typeof setTimeout> | undefined;
  /** Older messages couldn't be fetched, with none held to show: Try again does. */
  private olderFailed = false;
  /** The `inboxTheme` option, and the settings merged with it for the settings it was. */
  private theme: InboxTheme | undefined;
  private merged:
    { from: InboxSettings; theme: InboxTheme; settings: InboxSettings } | undefined;
  /** The inbox lists drawn in the site's own page, by their element. */
  private readonly listViews = new Map<Element, InboxView>();

  constructor(
    private readonly inbox: Inbox,
    /** The `inboxButton` option. */
    private readonly withButton: boolean,
    private readonly log: Log,
    /** For an inbox list in the site's page: its element, which it fills, */
    private readonly container?: Element,
    /** and the view that owns it, whose look it has and which tells it of changes. */
    private readonly owner?: InboxView,
  ) {
    if (!container) {
      inbox.onStatus = () => this.update();
    }
  }

  private get dark(): MediaQueryList {
    if (!this.darkMode) {
      const dark = matchMedia('(prefers-color-scheme: dark)');
      const changed = () => this.update();
      dark.addEventListener('change', changed);
      this.stops.push(() => dark.removeEventListener('change', changed));
      this.darkMode = dark;
    }
    return this.darkMode;
  }

  /** `inboxTheme` and `setInboxTheme()`: drawn again with it at once. */
  setTheme(theme: InboxTheme | undefined): void {
    this.theme = theme;
    this.update();
  }

  /** `inboxTheme`, for this view or the one that owns it. */
  private get look(): InboxTheme | undefined {
    return this.owner ? this.owner.theme : this.theme;
  }

  /** The workspace's inbox settings, with `inboxTheme` over its theme. */
  private get settings(): InboxSettings {
    if (this.owner) {
      return this.owner.settings;
    }
    const from = this.inbox.settings ?? INITIAL_SETTINGS;
    const { theme } = this;
    if (!theme) {
      return from;
    }
    if (this.merged?.from !== from || this.merged.theme !== theme) {
      const colors = { ...from.theme.colors, ...theme.colors };
      const settings: InboxSettings = {
        ...from,
        theme: {
          colors,
          fontFamily: theme.fontFamily ?? from.theme.fontFamily,
          baseFontSize: theme.baseFontSize ?? from.theme.baseFontSize,
          borderRadius: theme.borderRadius ?? from.theme.borderRadius,
        },
      };
      this.merged = { from, theme, settings };
      for (const mode of ['light', 'dark'] as const) {
        const ratio = contrast(colors.text![mode], colors.background![mode]);
        if (ratio < 4.5) {
          this.log(
            'error',
            `inboxTheme: text on the background is ${ratio.toFixed(1)}:1 in ${mode} mode, below 4.5:1`,
          );
        }
      }
    }
    return this.merged.settings;
  }

  /**
   * A label in the page's language, as Kirora sends it, or the SDK's English before
   * Kirora has answered; `{count}` and `{title}` filled in.
   */
  private label(
    name: keyof typeof DEFAULT_LABELS,
    fill: Record<string, string> = {},
  ): string {
    return translate(this.settings.labels?.[name], DEFAULT_LABELS[name]).replace(
      /\{(count|title)\}/g,
      (all, key: string) => fill[key] ?? all,
    );
  }

  /** Dark, as `inboxTheme` sets it or else as the system is. */
  private get isDark(): boolean {
    const mode = this.look?.mode;
    return mode ? mode === 'dark' : this.dark.matches;
  }

  /**
   * The inbox or its settings changed: drawn again. A drawing that fails is logged, and
   * stops neither the inbox it draws nor the page.
   */
  update(): void {
    try {
      this.redraw();
    } catch (error) {
      this.log('error', 'Could not draw the inbox', error);
    }
  }

  private redraw(): void {
    if (this.destroyed) {
      return;
    }
    const { settings } = this;
    if (this.container) {
      this.mount(settings);
    } else {
      // Where the button goes and how it looks is Kirora's to say.
      if (this.inbox.settings) {
        this.place(settings);
      }
      this.drawLists();
    }
    this.paint(settings);
    this.drawBadge();
    if (this.open) {
      this.keepUp(settings);
      this.drawList();
    }
  }

  /**
   * `openInbox()` and `closeInbox()`, and the button. Closing gives the focus back to what
   * opened it, unless `keepFocus`.
   */
  show(open: boolean, keepFocus = false): void {
    if (this.destroyed || open === this.open) {
      return;
    }
    this.open = open;
    this.button?.setAttribute('aria-expanded', String(open));
    if (open) {
      this.focusBefore = document.activeElement as HTMLElement | null;
      this.panelLayer = this.createLayer(this.settings, document.body, {
        all: 'initial',
        position: 'fixed',
        top: '0',
        left: '0',
        'z-index': '2147483647',
      });
      this.openedAt = Date.now();
      this.drawPanel();
      this.drawList();
      // Mark all as read, or Close while it's hidden.
      (this.canReadAll() ? this.readAll : this.closeButton)?.focus();
      this.listenWhileOpen();
      this.appear();
    } else {
      this.closePanel();
      if (keepFocus) {
        return;
      }
      // Back to the site's own control that opened it, or Kirora's button.
      const before = this.focusBefore;
      const onSite =
        before?.isConnected &&
        before !== document.body &&
        before !== this.buttonLayer?.host;
      const back = onSite ? before : this.button;
      if (back) {
        focusWithoutScrolling(back);
      }
    }
  }

  /**
   * Opens a message's link, or its button's. When that shows something on this page, the
   * panel closes, as it would cover it; a list in the site's page stays.
   */
  private openEntry(messageId: string, button?: 'primary' | 'secondary'): void {
    if (!this.inbox.open(messageId, button) || this.container) {
      return;
    }
    // The site may have moved the focus to what it opened: it stays there.
    const { activeElement } = document;
    this.show(
      false,
      activeElement !== document.body && activeElement !== this.panelLayer?.host,
    );
  }

  /** The open panel's words and corners, for new settings or another page language. */
  private keepUp(settings: InboxSettings): void {
    const { language } = pageLanguage();
    const { drawnFor } = this;
    if (drawnFor?.settings === settings && drawnFor.language === language) {
      return;
    }
    this.drawnFor = { settings, language };
    // Each row has labels of its own.
    this.rows.clear();
    this.notes.clear();
    const title = this.label('title');
    this.panel!.setAttribute('aria-label', title);
    this.heading!.textContent = title;
    this.readAll!.textContent = this.label('markAllAsRead');
    this.closeButton?.setAttribute('aria-label', this.label('close'));
    this.placePanel();
  }

  /** Drawn in the site's element, once, as an open panel without Close. */
  private mount(settings: InboxSettings): void {
    if (this.panelLayer) {
      return;
    }
    this.open = true;
    this.panelLayer = this.createLayer(settings, this.container!, {
      all: 'initial',
      display: 'block',
      height: '100%',
    });
    this.panelLayer.root.style.height = '100%';
    this.openedAt = Date.now();
    this.drawPanel();
    this.listenWhileOpen();
  }

  /** An inbox list in each element of the site's marked for one, drawn again. */
  private drawLists(): void {
    this.watchForSlot();
    const found = new Set(document.querySelectorAll?.(LIST) ?? []);
    this.listViews.forEach((view, element) => {
      // Gone, or emptied by the site: drawn again from the start.
      if (!found.has(element) || !view.panelLayer?.host.isConnected) {
        view.destroy();
        this.listViews.delete(element);
      }
    });
    found.forEach((element) => {
      let view = this.listViews.get(element);
      if (!view) {
        view = new InboxView(this.inbox, false, this.log, element, this);
        this.listViews.set(element, view);
      }
      view.update();
    });
  }

  /**
   * A tap outside or Escape closes the panel, and a resize places it again. In a list in
   * the site's page, only a message's options close.
   */
  private listenWhileOpen(): void {
    const { host, root } = this.panelLayer!;
    // From out here a closed shadow root's path ends at its host: what was tapped inside
    // is only known in there, below.
    const outside = (event: Event) => {
      const path = event.composedPath();
      if (path.includes(host)) {
        return;
      }
      this.closeMenu(false);
      if (
        !this.container &&
        !(this.buttonLayer && path.includes(this.buttonLayer.host))
      ) {
        this.show(false);
      }
    };
    // A tap anywhere else in the panel closes a message's options.
    root.addEventListener('pointerdown', (event) => {
      const { menu } = this;
      const path = event.composedPath();
      if (menu && !path.includes(menu.element) && !path.includes(menu.opener)) {
        this.closeMenu(false);
      }
    });
    const pressed = (event: KeyboardEvent) => {
      // As the whole screen, it covers the page: Tab stays inside.
      if (event.key === 'Tab' && !this.container && isNarrow()) {
        trapTab(event, this.panel!, this.panelLayer!.shadow.activeElement);
      }
      if (event.key !== 'Escape') {
        return;
      }
      // A message's options close first, then the panel.
      if (this.menu) {
        event.stopPropagation();
        this.closeMenu(true);
      } else if (!this.container) {
        // This key press closes the panel alone, not a message behind it.
        event.stopPropagation();
        this.show(false);
      }
    };
    // A list in the page may scroll with it, or with any box around it.
    const moved = () => (this.container ? this.nearEnd() : this.placePanel());
    document.addEventListener('pointerdown', outside, true);
    addEventListener('keydown', pressed, true);
    addEventListener('resize', moved);
    if (this.container) {
      addEventListener('scroll', moved, { capture: true, passive: true });
    }
    this.panelStops.push(() => {
      document.removeEventListener('pointerdown', outside, true);
      removeEventListener('keydown', pressed, true);
      removeEventListener('resize', moved);
      removeEventListener('scroll', moved, true);
    });
  }

  private closePanel(): void {
    this.olderFailed = false;
    this.closeMenu(false);
    clearTimeout(this.statusTimer);
    this.panelStops.splice(0).forEach((stop) => stop());
    this.panelLayer?.host.remove();
    this.panelLayer = undefined;
    this.panel = undefined;
    this.heading = undefined;
    this.drawnFor = undefined;
    this.notes.clear();
    this.rows.clear();
    this.list = undefined;
    this.readAll = undefined;
    this.closeButton = undefined;
  }

  /** Signed out or stopped: everything goes. */
  destroy(): void {
    this.destroyed = true;
    clearTimeout(this.failedTimer);
    if (!this.container) {
      this.inbox.onStatus = undefined;
    }
    this.listViews.forEach((view) => view.destroy());
    this.listViews.clear();
    this.stops.forEach((stop) => stop());
    this.stopWatching?.();
    this.closePanel();
    this.removeButton();
  }

  /** The button inside the site's element, or floating, or none (template 5.3). */
  private place(settings: InboxSettings): void {
    if (!this.withButton) {
      return;
    }
    // Kirora changed them at a reconnect: drawn again, in its new place.
    const as = `${settings.position} ${settings.icon}`;
    if (this.drawnAs !== as) {
      this.drawnAs = as;
      this.removeButton();
      this.slot = undefined;
    }
    // Taken off the page with what was around it: drawn again.
    if (this.button && !this.buttonLayer?.host.isConnected) {
      this.removeButton();
    }
    if (settings.position === 'inline') {
      const slot = document.querySelector?.(SLOT) ?? undefined;
      if (slot !== this.slot) {
        this.slot = slot;
        this.removeButton();
      }
      if (!slot) {
        return;
      }
    }
    if (!this.button) {
      this.buttonLayer = this.createLayer(
        settings,
        this.slot ?? document.body,
        this.slot
          ? { all: 'initial', display: 'inline-block', position: 'relative' }
          : {
              all: 'initial',
              position: 'fixed',
              top: '0',
              left: '0',
              'z-index': '2147483646',
            },
      );
      this.drawButton(settings);
    }
  }

  private removeButton(): void {
    this.buttonLayer?.host.remove();
    this.buttonLayer = undefined;
    this.button = undefined;
  }

  /** Watches for the site's element to appear, or be replaced. */
  private watchForSlot(): void {
    this.stopWatching ??= watchDocument(() => {
      const slot = document.querySelector(SLOT) ?? undefined;
      const lists = document.querySelectorAll(LIST);
      if (
        (this.withButton &&
          this.inbox.settings?.position === 'inline' &&
          slot !== this.slot) ||
        (this.buttonLayer && !this.buttonLayer.host.isConnected) ||
        lists.length !== this.listViews.size ||
        [...lists].some(
          (element) => !this.listViews.get(element)?.panelLayer?.host.isConnected,
        )
      ) {
        this.update();
      }
    });
  }

  private createLayer(settings: InboxSettings, parent: Element, style: Style): Layer {
    const host = h('div', style);
    const shadow = host.attachShadow({ mode: 'closed' });
    const root = h('div', {
      'line-height': '1.4',
      color: 'var(--k-text)',
    });
    shadow.append(root);
    parent.append(host);
    const layer = { host, shadow, root };
    this.paint(settings, layer);
    return layer;
  }

  /** The theme's colours for the current mode (clause 8.2). */
  private paint(settings: InboxSettings, only?: Layer): void {
    const layers = (only ? [only] : [this.buttonLayer, this.panelLayer]).filter(
      (layer): layer is Layer => !!layer,
    );
    if (!layers.length) {
      return;
    }
    const dark = this.isDark;
    const shadow = this.look?.shadow;
    for (const layer of layers) {
      layer.root.style.setProperty('font-family', font(settings.theme.fontFamily));
      layer.root.style.setProperty('font-size', `${settings.theme.baseFontSize}px`);
      layer.root.style.setProperty(
        '--k-raise',
        shadow === 'none' ? 'none' : shadow === 'small' ? SHADOWS.small : SHADOWS.large,
      );
      for (const [name, value] of colorVariables(settings.theme, dark)) {
        layer.root.style.setProperty(name, value);
      }
      layer.root.style.setProperty(
        '--k-unread',
        `var(--k-${settings.unreadIndicatorColor},var(--k-accent))`,
      );
      layer.root.style.setProperty('color-scheme', dark ? 'dark' : 'light');
      // Where a shadow hardly shows, a deeper one.
      layer.root.style.setProperty(
        '--k-lift',
        shadow === 'none'
          ? 'none'
          : shadow === 'small'
            ? SHADOWS.medium
            : dark
              ? '0 18px 48px rgba(0,0,0,.5)'
              : '0 18px 48px rgba(21,24,30,.16)',
      );
    }
  }

  private drawButton(settings: InboxSettings): void {
    const floating = settings.position !== 'inline';
    const corner = settings.position;
    const button = h(
      'button',
      {
        position: floating ? 'fixed' : 'relative',
        display: 'flex',
        'align-items': 'center',
        'justify-content': 'center',
        width: floating ? '52px' : '44px',
        height: floating ? '52px' : '44px',
        // In the site's own bar, a rounded square; floating over the page, a circle.
        'border-radius': floating ? '50%' : '10px',
        color: 'var(--k-text)',
        background: floating ? 'var(--k-background)' : 'transparent',
        'box-shadow': floating ? 'var(--k-raise)' : undefined,
        transition: 'background-color .12s',
        ...(floating && {
          [corner.startsWith('top') ? 'top' : 'bottom']: '16px',
          [corner.endsWith('Start') ? 'left' : 'right']: '16px',
        }),
      },
      { type: 'button', 'aria-haspopup': 'dialog', 'aria-expanded': String(this.open) },
    );
    if (settings.icon === 'bell' || settings.icon === 'envelope') {
      button.append(svg(settings.icon === 'bell' ? BELL : ENVELOPE, 24, 1.8));
    } else {
      button.append(
        h('img', { width: '24px', height: '24px' }, { src: settings.icon, alt: '' }),
      );
    }
    this.badge = h(
      'span',
      {
        position: 'absolute',
        top: floating ? '4px' : '3px',
        right: floating ? '4px' : '1px',
        'min-width': '18px',
        height: '18px',
        padding: '0 5px',
        'border-radius': '9px',
        background: 'var(--k-unread)',
        color: 'var(--k-buttonText)',
        'font-size': '11px',
        'font-weight': '700',
        'line-height': '18px',
        'text-align': 'center',
        'pointer-events': 'none',
      },
      { 'aria-hidden': 'true' },
    );
    button.append(this.badge);
    tintOnInteraction(button, 'grey', floating ? 'var(--k-background)' : 'transparent');
    button.addEventListener('click', () => this.show(!this.open));
    this.button = button;
    this.buttonLayer!.root.append(button);
    this.drawBadge();
  }

  /** The unread count on the button, and in its name for assistive technology. */
  private drawBadge(): void {
    const { settings } = this;
    if (!this.badge || !this.button) {
      return;
    }
    // Where the workspace turns the count off, the button shows and says none.
    const count = settings.showUnreadCount ? this.inbox.unreadCount : 0;
    this.badge.textContent = count > 99 ? '99+' : String(count);
    this.badge.style.display = count > 0 ? 'block' : 'none';
    const title = this.label('title');
    this.button.setAttribute(
      'aria-label',
      count > 0
        ? `${title}, ${this.label('unreadCount', { count: String(count) })}`
        : title,
    );
  }

  private drawPanel(): void {
    const inPage = !!this.container;
    // In the site's page it fills the element the site sized: no edge, corners or shadow.
    const panel = h(
      'div',
      {
        position: inPage ? 'relative' : 'fixed',
        display: 'flex',
        'flex-direction': 'column',
        height: inPage ? '100%' : undefined,
        background: 'var(--k-background)',
        border: inPage ? undefined : '1px solid var(--k-text-10)',
        'box-shadow': inPage ? undefined : 'var(--k-lift)',
        overflow: 'hidden',
        outline: 'none',
      },
      // Focusable by the SDK, for when the control that had focus goes.
      { role: inPage ? 'region' : 'dialog', tabindex: '-1' },
    );
    const header = h('div', {
      display: 'flex',
      'align-items': 'center',
      padding: '8px 8px 8px 20px',
      'border-bottom': '1px solid var(--k-text-10)',
      'flex-shrink': '0',
    });
    const heading = h('h2', {
      flex: '1 1 auto',
      'font-size': '18px',
      'font-weight': '700',
      'line-height': '1.3',
    });
    this.heading = heading;
    const readAll = this.textButton(() => this.change(this.inbox.markAllRead()));
    this.readAll = readAll;
    // In the site's page, its own heading names it: Mark all as read alone, at the end.
    if (inPage) {
      header.style.justifyContent = 'flex-end';
      header.append(readAll);
    } else {
      header.append(heading, readAll);
    }
    if (!inPage) {
      const close = this.iconButton(CROSS, '', () => this.show(false), 22);
      close.style.color = 'var(--k-text)';
      this.closeButton = close;
      header.append(close);
    }
    const list = h('ul', {
      overflow: 'auto',
      flex: '1 1 auto',
      display: 'flex',
      'flex-direction': 'column',
      padding: '0',
      'list-style': 'none',
    });
    list.addEventListener('scroll', () => this.nearEnd());
    panel.append(header, list);
    this.panel = panel;
    this.list = list;
    this.panelLayer!.root.append(panel);
    this.keepUp(this.settings);
  }

  /** Scrolled to near the bottom, or too few to scroll: older messages, if any, load. */
  private nearEnd(): void {
    const list = this.list;
    // Near the end of its own scrolling, and of the screen, for a list the page scrolls.
    // Whether there's more comes first: the rest makes the browser lay the page out.
    if (
      this.inbox.hasMore &&
      list?.clientHeight &&
      list.scrollTop + list.clientHeight >= list.scrollHeight - 200 &&
      list.getBoundingClientRect().bottom <= innerHeight + 200
    ) {
      // A failure is tried again on the next scroll.
      this.inbox.fetchNextPage().catch(() => undefined);
    }
  }

  /** Comes in from the button's side, or up from the bottom as the whole screen. */
  private appear(): void {
    const panel = this.panel;
    if (!panel?.animate) {
      return;
    }
    const less = prefersReducedMotion();
    const below = panel.style.top !== '' && panel.style.top !== '0px';
    const from = isNarrow() ? 40 : below ? -8 : 8;
    panel.animate(
      [
        { opacity: 0, transform: less ? 'none' : `translateY(${from}px)` },
        { opacity: 1, transform: 'none' },
      ],
      { duration: less ? REDUCED_MOTION_MS : TRANSITION_MS, easing: ENTER_EASING },
    );
  }

  private placePanel(): void {
    const panel = this.panel;
    if (!panel || this.container) {
      return;
    }
    const { settings } = this;
    const narrow = isNarrow();
    if (narrow) {
      panel.setAttribute('aria-modal', 'true');
    } else {
      panel.removeAttribute('aria-modal');
    }
    for (const name of ['top', 'bottom', 'left', 'right', 'height', 'max-height']) {
      panel.style.removeProperty(name);
    }
    panel.style.borderRadius = narrow ? '0' : `${settings.theme.borderRadius + 4}px`;
    panel.style.borderWidth = narrow ? '0' : '1px';
    for (const [name, value] of Object.entries(this.panelPlace(narrow))) {
      panel.style.setProperty(name, value ?? null);
    }
  }

  /** Beside the button, on the side with room; or the whole screen when narrow. */
  private panelPlace(narrow: boolean): Style {
    if (narrow) {
      return COVER_STYLE;
    }
    const width = Math.min(this.look?.panelWidth ?? PANEL_WIDTH, innerWidth - 16);
    const rect = this.button?.getBoundingClientRect();
    if (!rect) {
      return {
        width: `${width}px`,
        top: '16px',
        right: '16px',
        height: `${Math.min(PANEL_HEIGHT, innerHeight - 32)}px`,
      };
    }
    const below = rect.top < innerHeight / 2;
    const left = Math.min(Math.max(8, rect.right - width), innerWidth - 8 - width);
    const room = below ? innerHeight - rect.bottom - 16 : rect.top - 16;
    return {
      width: `${width}px`,
      left: `${left}px`,
      height: `${Math.max(200, Math.min(PANEL_HEIGHT, room - 8))}px`,
      ...(below
        ? { top: `${rect.bottom + 8}px` }
        : { bottom: `${innerHeight - rect.top + 8}px` }),
    };
  }

  private drawList(): void {
    const list = this.list;
    if (!list) {
      return;
    }
    // Focus stays on the same message, or the same part of it, when drawn again.
    const focused = this.panelLayer?.shadow.activeElement;
    const focusKey = focused?.getAttribute('data-k-key');
    // Where in the list it was, for when its message goes.
    const items = [...list.querySelectorAll('li')];
    const focusedAt = items.findIndex((item) => focused && item.contains(focused));
    const entries = this.inbox.list();
    // Only while something is unread; focus on it moves to Close as it hides.
    const readAll = this.readAll!;
    readAll.style.visibility = this.canReadAll() ? '' : 'hidden';
    const home = () => (this.closeButton ?? this.panel)?.focus();
    if (focused === readAll && !this.canReadAll()) {
      home();
    }
    clearTimeout(this.statusTimer);
    this.statusTimer = undefined;
    const { loaded, downSince } = this.inbox;
    const now = Date.now();
    /** What the list shows, in order. */
    const shown: HTMLElement[] = [];
    /** A note, the same element as before while it says the same. */
    const notes = new Map<string, HTMLElement>();
    const note = (says: string, make: () => HTMLElement) => {
      const element = this.notes.get(says) ?? make();
      notes.set(says, element);
      shown.push(element);
    };
    const show = () => {
      this.notes = notes;
      // A menu goes with its row; the rows kept stay where they are.
      const menu = this.menu?.element;
      if (menu && !shown.some((item) => item.contains(menu))) {
        this.closeMenu(false);
      }
      const keep = new Set<Element>(shown);
      [...list.children].forEach((child) => {
        if (!keep.has(child)) {
          child.remove();
        }
      });
      shown.forEach((item, index) => {
        if (list.children[index] !== item) {
          list.insertBefore(item, list.children[index] ?? null);
        }
      });
    };
    if (!loaded) {
      this.rows.clear();
      if (downSince !== undefined) {
        note('failed', () => this.drawFailed());
      } else if (now - this.openedAt >= LOADING_AFTER_MS) {
        note('loading', () => this.drawLoading());
      } else {
        this.statusTimer = setTimeout(
          () => this.update(),
          this.openedAt + LOADING_AFTER_MS - now,
        );
      }
      show();
      if (focusedAt >= 0 && !list.contains(focused!)) {
        home();
      }
      return;
    }
    const offline =
      navigator.onLine === false ||
      (downSince !== undefined && now - downSince >= OFFLINE_AFTER_MS);
    if (now - this.failedAt < CHANGE_FAILED_MS) {
      note(`changeFailed ${this.failedAt}`, () =>
        this.drawNoteBar(this.label('changeFailed'), 'alert'),
      );
    }
    if (offline) {
      note('offline', () => this.drawNoteBar(this.label('offline'), 'status'));
    } else if (downSince !== undefined) {
      this.statusTimer = setTimeout(
        () => this.update(),
        downSince + OFFLINE_AFTER_MS - now,
      );
    }
    if (entries.length === 0) {
      this.rows.clear();
      if (!this.inbox.hasMore) {
        note('empty', () =>
          this.drawNote(BELL, this.label('emptyTitle'), this.label('emptyText')),
        );
      } else if (this.olderFailed) {
        note('failed', () => this.drawFailed());
      } else {
        // All those held went, but there are older ones.
        note('loading', () => this.drawLoading());
        this.inbox.fetchNextPage().catch(() => {
          this.olderFailed = true;
          this.update();
        });
      }
      show();
      if (focusedAt >= 0) {
        home();
      }
      return;
    }
    this.olderFailed = false;
    // Nothing else may change for hours, but the times do.
    this.statusTimer ??= setTimeout(() => this.update(), CLOCK_MS);
    const drawn = new Map<string, { drawnFrom: string; item: HTMLElement }>();
    for (const entry of entries) {
      // Its time as shown is part of it: "2 min" becomes "3 min".
      const drawnFrom = JSON.stringify([entry, sentWhen(entry.sentAt, entry.language)]);
      const kept = this.rows.get(entry.messageId);
      const row =
        kept?.drawnFrom === drawnFrom ? kept : { drawnFrom, item: this.drawEntry(entry) };
      drawn.set(entry.messageId, row);
      shown.push(row.item);
    }
    this.rows = drawn;
    show();
    this.nearEnd();
    // Still in the list: focus didn't move.
    if (focusedAt < 0 || (focused && list.contains(focused))) {
      return;
    }
    // The same control again; or, when its message went, the message now in its place.
    const same =
      focusKey &&
      list.querySelector<HTMLElement>(`[data-k-key="${CSS.escape(focusKey)}"]`);
    const rows = list.querySelectorAll<HTMLElement>('[data-k-open]');
    (same || rows[Math.min(focusedAt, rows.length - 1)])?.focus();
  }

  /** Grey rows where messages will be, while the first list loads. */
  private drawLoading(): HTMLElement {
    const rows = h(
      'li',
      { padding: '0' },
      { role: 'status', 'aria-label': this.label('loading') },
    );
    const bar = (width: string, height: number) =>
      h('span', {
        display: 'block',
        width,
        height: `${height}px`,
        'margin-top': '10px',
        'border-radius': '6px',
        background: 'var(--k-text-8)',
      });
    for (const widths of [
      ['60%', '95%', '80%'],
      ['55%', '90%', '45%'],
      ['65%', '95%', '70%'],
      ['50%', '85%', '60%'],
      ['60%', '95%', '50%'],
    ]) {
      const row = h('div', { display: 'flex', padding: '18px 20px' });
      row.append(
        h('span', {
          width: '40px',
          height: '40px',
          'flex-shrink': '0',
          'border-radius': '10px',
          background: 'var(--k-text-8)',
          'margin-inline-end': '12px',
        }),
      );
      const lines = h('div', { flex: '1 1 auto', 'margin-top': '-10px' });
      lines.append(bar(widths[0]!, 14), bar(widths[1]!, 12), bar(widths[2]!, 12));
      row.append(lines);
      rows.append(row);
    }
    return rows;
  }

  /** Nothing held and Kirora can't be reached: what happened, and Try again. */
  private drawFailed(): HTMLElement {
    const failed = this.drawNote(
      ALERT,
      this.label('loadFailedTitle'),
      this.label('loadFailedText'),
    );
    failed.setAttribute('role', 'alert');
    const retry = h(
      'button',
      {
        'margin-top': '16px',
        'min-height': '44px',
        padding: '0 20px',
        'border-radius': '10px',
        background: 'var(--k-accent)',
        color: 'var(--k-buttonText)',
        'font-size': '15px',
        'font-weight': '600',
      },
      { type: 'button' },
    );
    retry.textContent = this.label('tryAgain');
    tintOnInteraction(retry, 'filled', '', 3);
    retry.addEventListener('click', () => {
      this.olderFailed = false;
      this.inbox.retry();
      this.update();
    });
    failed.append(retry);
    return failed;
  }

  /** A change made here: if Kirora refuses it, a note says so for a few seconds. */
  private change(made: Promise<void>): void {
    made.catch(() => {
      this.failedAt = Date.now();
      clearTimeout(this.failedTimer);
      this.failedTimer = setTimeout(() => this.update(), CHANGE_FAILED_MS);
      this.update();
    });
  }

  /** A line above the messages: they're saved ones, or a change wasn't saved. */
  private drawNoteBar(text: string, role: string): HTMLElement {
    const note = h(
      'li',
      {
        padding: '10px 16px',
        background: 'var(--k-text-8)',
        'font-size': '14px',
        'line-height': '1.43',
        'flex-shrink': '0',
      },
      { role },
    );
    note.textContent = text;
    return note;
  }

  /** An icon, a title and a line, centred in the panel: empty, or failed. */
  private drawNote(icon: string, title: string, text: string): HTMLElement {
    const note = h('li', {
      flex: '1 1 auto',
      display: 'flex',
      'flex-direction': 'column',
      'align-items': 'center',
      'justify-content': 'center',
      padding: '40px',
      'text-align': 'center',
    });
    const symbol = svg(icon, 28, 1.8);
    symbol.style.color = 'var(--k-text-65)';
    const heading = h('p', {
      'margin-top': '10px',
      'font-size': '18px',
      'line-height': '1.33',
      'font-weight': '600',
    });
    heading.textContent = title;
    const line = h('p', {
      'margin-top': '6px',
      'font-size': '15px',
      'line-height': '1.47',
      color: 'var(--k-text-65)',
    });
    line.textContent = text;
    note.append(symbol, heading, line);
    return note;
  }

  /** One message: shown whole, never cut short (clause 5.6). */
  private drawEntry(entry: InboxEntry): HTMLElement {
    const shade = entry.read ? 'transparent' : 'var(--k-accent-4)';
    const item = h(
      'li',
      {
        position: 'relative',
        display: 'flex',
        'align-items': 'flex-start',
        padding: '16px 4px 16px 12px',
        'border-bottom': '1px solid var(--k-text-10)',
        background: shade,
        transition: 'background-color .12s, box-shadow .12s',
      },
      { dir: entry.direction, lang: entry.language },
    );
    // Unread: a dot at the start, in a column kept when read so the words don't move.
    const dot = h('span', {
      width: '9px',
      height: '9px',
      'margin-top': '7px',
      'border-radius': '50%',
      'flex-shrink': '0',
      background: entry.read ? 'transparent' : 'var(--k-unread)',
    });
    item.append(dot);
    const content = h('div', {
      flex: '1 1 auto',
      'min-width': '0',
      display: 'flex',
      'align-items': 'flex-start',
      'padding-inline-start': '4px',
    });
    // The icon 24 square in a 40 tinted tile, in its own column (the Inbox boards).
    if (entry.iconUrl) {
      const tile = h('div', {
        width: '40px',
        height: '40px',
        'flex-shrink': '0',
        display: 'flex',
        'align-items': 'center',
        'justify-content': 'center',
        'border-radius': '10px',
        background: entry.iconBackgroundColor
          ? inboxColor(entry.iconBackgroundColor)
          : 'var(--k-text-4)',
        'margin-inline-end': '12px',
      });
      const icon = decorativeImage(entry.iconUrl, {
        width: '24px',
        height: '24px',
        'border-radius': '0',
        background: 'none',
        'object-fit': 'contain',
      });
      if (entry.iconColor) {
        paintIn(icon, entry.iconUrl, inboxColor(entry.iconColor), 'contain');
      }
      // No empty tile for an icon that doesn't load.
      icon.addEventListener('error', () => tile.remove(), { once: true });
      tile.append(icon);
      content.append(tile);
    }
    const text = h('div', { flex: '1 1 auto', 'min-width': '0' });
    // The title and words are one button: it opens the message.
    const open = h(
      'button',
      {
        display: 'block',
        width: '100%',
        'text-align': 'start',
        'border-radius': '6px',
      },
      { type: 'button', 'data-k-key': `${entry.messageId}:open`, 'data-k-open': '' },
    );
    const titleRow = h('span', {
      display: 'flex',
      'align-items': 'baseline',
    });
    const title = h('span', {
      flex: '1 1 auto',
      'min-width': '0',
      'font-size': '16px',
      'line-height': '1.375',
      'font-weight': entry.read ? '500' : '700',
      'overflow-wrap': 'anywhere',
    });
    title.textContent = entry.title;
    if (!entry.read) {
      // Heard instead of the title, as the label puts the words in its language's order.
      const seen = h('span', {}, { 'aria-hidden': 'true' });
      seen.textContent = entry.title;
      const heard = h('span', VISUALLY_HIDDEN);
      heard.textContent = this.label('unreadMessage', { title: entry.title });
      title.textContent = '';
      title.append(heard, seen);
    }
    const time = h(
      'time',
      {
        'flex-shrink': '0',
        'margin-inline-start': '8px',
        'font-size': '13px',
        'line-height': '1.7',
        color: 'var(--k-mutedText,var(--k-text-65))',
      },
      {
        datetime: new Date(entry.sentAt).toISOString(),
        title: sentOn(entry.sentAt, entry.language),
      },
    );
    time.textContent = sentWhen(entry.sentAt, entry.language);
    titleRow.append(title, time);
    open.append(titleRow);
    if (entry.body) {
      const body = h('span', {
        display: 'block',
        'margin-top': '2px',
        'font-size': '15px',
        'line-height': '1.47',
        color: 'var(--k-mutedText,var(--k-text-65))',
        'white-space': 'pre-wrap',
        'overflow-wrap': 'anywhere',
      });
      body.textContent = entry.body;
      open.append(body);
    }
    // Its picture, wide under the words, as in a push; decorative.
    if (entry.imageUrl) {
      open.append(
        decorativeImage(entry.imageUrl, {
          display: 'block',
          width: '100%',
          'max-height': '200px',
          'margin-top': '10px',
        }),
      );
    }
    interactive(open);
    open.addEventListener('click', () => this.openEntry(entry.messageId));
    text.append(open);
    if (entry.buttons.length) {
      const row = h('div', { display: 'flex', 'flex-wrap': 'wrap', 'margin-top': '4px' });
      entry.buttons.forEach((button, index) => {
        const primary = index === 0;
        const control = h(
          'button',
          {
            'min-height': '44px',
            padding: '0 16px',
            'margin-inline-end': '8px',
            'margin-top': '8px',
            'font-size': '15px',
            'font-weight': '600',
            'border-radius': '10px',
            background: primary ? 'var(--k-accent)' : 'transparent',
            color: primary ? 'var(--k-buttonText)' : 'var(--k-link,var(--k-accent))',
            border: primary ? '0' : '1px solid var(--k-accent)',
          },
          { type: 'button', 'data-k-key': `${entry.messageId}:${index}` },
        );
        control.textContent = button.title;
        tintOnInteraction(control, primary ? 'filled' : 'accent', 'transparent', 3);
        control.addEventListener('click', () =>
          this.openEntry(entry.messageId, primary ? 'primary' : 'secondary'),
        );
        row.append(control);
      });
      text.append(row);
    }
    content.append(text);
    item.append(content);
    const options = this.iconButton(
      MORE,
      this.label('messageOptions', { title: entry.title }),
      () => this.toggleMenu(entry, options),
      20,
      3.6,
    );
    options.setAttribute('data-k-key', `${entry.messageId}:options`);
    options.setAttribute('aria-haspopup', 'menu');
    options.setAttribute('aria-expanded', 'false');
    options.style.marginTop = '-10px';
    item.append(options);
    // Under the pointer: a faint grey over its own colour, read or unread.
    item.addEventListener('pointerenter', (event) => {
      if (event.pointerType !== 'touch') {
        item.style.boxShadow = 'inset 0 0 0 999px var(--k-text-4)';
      }
    });
    item.addEventListener('pointerleave', () => (item.style.boxShadow = ''));
    return item;
  }

  /** Mark all as read: only with messages loaded and some of them unread. */
  private canReadAll(): boolean {
    return this.inbox.loaded && this.inbox.unreadCount > 0;
  }

  /** A message's options under its button: read or unread, and delete where it may. */
  private toggleMenu(entry: InboxEntry, opener: HTMLElement): void {
    const wasOpen = this.menu?.opener === opener;
    this.closeMenu(false);
    if (wasOpen) {
      return;
    }
    const menu = h(
      'div',
      {
        position: 'absolute',
        top: '44px',
        'z-index': '1',
        'min-width': '200px',
        padding: '4px',
        'border-radius': '12px',
        background: 'var(--k-background)',
        border: '1px solid var(--k-text-10)',
        'box-shadow': SHADOWS.large,
      },
      { role: 'menu' },
    );
    // At the end of the line: the right in English, the left in Arabic.
    menu.style.setProperty(entry.direction === 'rtl' ? 'left' : 'right', '8px');
    const item = (words: string, run: () => void, danger = false) => {
      const control = h(
        'button',
        {
          display: 'block',
          width: '100%',
          'min-height': '44px',
          padding: '0 12px',
          'text-align': 'start',
          'font-size': '15px',
          'font-weight': '500',
          'border-radius': '8px',
          color: danger ? 'var(--k-error)' : 'var(--k-text)',
        },
        { type: 'button', role: 'menuitem' },
      );
      control.textContent = words;
      tintOnInteraction(control, 'grey');
      control.addEventListener('click', () => {
        this.closeMenu(true);
        run();
      });
      menu.append(control);
    };
    item(this.label(entry.read ? 'markAsUnread' : 'markAsRead'), () => {
      this.change(this.inbox.markRead(entry.messageId, !entry.read));
    });
    if (entry.deletable) {
      item(
        this.label('delete'),
        () => this.change(this.inbox.remove(entry.messageId)),
        true,
      );
    }
    // Arrow keys move between the items, as in any menu.
    menu.addEventListener('keydown', (event) => {
      const items = [...menu.querySelectorAll<HTMLElement>('button')];
      const at = items.indexOf(event.target as HTMLElement);
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const step = event.key === 'ArrowDown' ? 1 : -1;
        items[(at + step + items.length) % items.length]?.focus();
      } else if (event.key === 'Tab') {
        this.closeMenu(false);
      }
    });
    opener.setAttribute('aria-expanded', 'true');
    opener.parentElement!.append(menu);
    this.menu = { element: menu, opener };
    // Under the last message, it runs past what shows.
    menu.scrollIntoView?.({ block: 'nearest' });
    menu.querySelector<HTMLElement>('button')?.focus();
  }

  /** Closes a message's options; `refocus`: back on its button. */
  private closeMenu(refocus: boolean): void {
    const menu = this.menu;
    this.menu = undefined;
    if (!menu) {
      return;
    }
    menu.element.remove();
    menu.opener.setAttribute('aria-expanded', 'false');
    if (refocus) {
      menu.opener.focus();
    }
  }

  private textButton(onClick: () => void): HTMLElement {
    const button = h(
      'button',
      {
        'min-height': '44px',
        padding: '0 12px',
        'font-size': '14px',
        'font-weight': '600',
        color: 'var(--k-link,var(--k-accent))',
        'border-radius': '10px',
      },
      { type: 'button' },
    );
    tintOnInteraction(button, 'accent');
    button.addEventListener('click', onClick);
    return button;
  }

  private iconButton(
    path: string,
    label: string,
    onClick: () => void,
    size: number,
    stroke = 1.8,
  ): HTMLElement {
    const button = h(
      'button',
      {
        display: 'flex',
        'align-items': 'center',
        'justify-content': 'center',
        width: '44px',
        height: '44px',
        'flex-shrink': '0',
        'border-radius': '10px',
        color: 'var(--k-mutedText,var(--k-text-65))',
      },
      { type: 'button', 'aria-label': label },
    );
    button.append(svg(path, size, stroke));
    tintOnInteraction(button, 'grey');
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      onClick();
    });
    return button;
  }
}
