// Draws the components of a delivery (Message Format clauses 6 to 8). Every display mode
// draws its content with these.

import type { ColorMode } from './color-mode.js';
import {
  shownTabIndex,
  type Action,
  type Component,
  type Size,
  type Span,
  type TextStyle,
} from './delivery.js';
import {
  color,
  COVER_STYLE,
  effectStyle,
  fill,
  font,
  withoutUndefined,
  h,
  interactive,
  onWidthChange,
  paddingStyle,
  paintIn,
  px,
  ACCENT_SOFT_COLOR,
  svg,
  TICK,
  tintOnInteraction,
  type Style,
  type Theme,
  WEIGHTS,
} from './dom.js';
import { focusWithoutScrolling } from './focus.js';
import { drawHtml, drawVideo } from './media.js';
import { questionControls } from './question-controls.js';
import type { Entry } from './questions.js';

/** Sizes, weights and line heights of the text variants (clause 8.3), at base size 16. */
const VARIANTS: Record<string, [size: number, weight: number, lineHeight: number]> = {
  // Size, weight and line height on the Foundations board: 24/31, 18/23, 16/22, 14/20.
  title: [24, 700, 31 / 24],
  heading: [18, 600, 23 / 18],
  body: [16, 400, 22 / 16],
  caption: [14, 400, 20 / 14],
};

const FLEX: Record<string, string> = {
  start: 'flex-start',
  center: 'center',
  end: 'flex-end',
  stretch: 'stretch',
  spaceBetween: 'space-between',
};

/** How stack aligns its other children: [inline, block]. */
const STACK: Record<string, [string, string]> = {
  topStart: ['start', 'start'],
  top: ['center', 'start'],
  topEnd: ['end', 'start'],
  start: ['start', 'center'],
  center: ['center', 'center'],
  end: ['end', 'center'],
  bottomStart: ['start', 'end'],
  bottom: ['center', 'end'],
  bottomEnd: ['end', 'end'],
};

/** What drawing components needs from the display. */
export type ComponentHandlers = {
  /** Light or dark, and when it changes. */
  colorMode: ColorMode;
  /**
   * A component (or a span of a text component) with actions was activated. `false` when
   * that is ignored, as the message or its step has only just come in.
   */
  activate(componentId: string, actions: Action[]): boolean;
  /** An image failed to load. The message stays open (clause 15.3). */
  imageFailed(): void;
  /** What the customer entered before in a question, to draw it again (clause 10.1). */
  entry(key: string): Entry | undefined;
  /** The customer changed what they entered in a question. */
  entered(key: string, entry: Entry): void;
  /** Keeps something with the answers that isn't one, such as the tab showing. */
  keep(key: string, entry: Entry): void;
  /**
   * An html document asked for an action with `kirora.perform` (clause 17.4); `tapped`
   * when the customer has just tapped inside it.
   */
  htmlAction(componentId: string, action: unknown, tapped: boolean): void;
  /** A video first played, first reached its end, or can't be played (15.2, 15.3). */
  video(componentId: string, event: 'started' | 'completed' | 'failed'): void;
  /** A countdown that closes the message at zero reached it (clause 6.13). */
  countdownEnded(): void;
  /** A choice with `submitOnChoose` was made: the step's answers are sent. */
  submit(): void;
};

/** Components as drawn. */
export type DrawnComponents = {
  element: HTMLElement;
  /** The questions, by id. */
  fields: Map<string, Field>;
  /** Stops any video, as the step changes or the message closes. */
  stop(): void;
  /** Whether every html document loaded in time (clause 17.4); true without any. */
  loaded: Promise<boolean>;
};

/** A question's control as drawn. */
type Field = {
  /** Shows the problem that blocks the step, or none (clause 10.2). */
  showProblem(message: string | undefined): void;
  focus(): void;
};

/** Numbers each set of tabs, for the ids that tie a tab to its panel. */
let tabListCount = 0;

/** What the parts of one drawing share: the message's look, and what it's made so far. */
export type DrawContext = {
  theme: Theme;
  handlers: ComponentHandlers;
  direction: 'ltr' | 'rtl';
  language: string;
  /** A size at the theme's base size, in px. */
  scale: (size: number) => string;
  /** What to stop when the drawing goes: videos, timers and observers. */
  stops: (() => void)[];
  /** The html documents loading. */
  loading: Promise<boolean>[];
  fields: Map<string, Field>;
  textStyle: (component: TextStyle) => Style;
  drawSpan: (span: Span, componentId: string | undefined) => HTMLElement;
};

type Button = Extract<Component, { type: 'button' }>;

const isButton = (component: Component): component is Button =>
  component.type === 'button';

/** Whether all it holds has a width of its own: a video or a progress bar has none. */
const hugsContent = (component: Component): boolean =>
  component.type === 'text' ||
  (component.type === 'button' && component.width !== 'fill') ||
  (component.type === 'image' && typeof component.displayWidth === 'number') ||
  ((component.type === 'row' || component.type === 'column') &&
    component.width !== 'fill' &&
    component.children.every(hugsContent));

/** A link with nothing drawn round it and no padding of its own. */
const isPlainLink = (component: Component): boolean =>
  isButton(component) &&
  component.variant === 'link' &&
  (component.width ?? 'fit') === 'fit' &&
  component.padding === undefined &&
  !component.backgroundColor &&
  !component.borderColor &&
  !component.borderWidth;

/**
 * Draws `root` and the components inside it. Nothing the delivery holds is read as
 * markup: text is set as text.
 */
export function drawComponents(
  root: Component,
  theme: Theme,
  handlers: ComponentHandlers,
  direction: 'ltr' | 'rtl' = 'ltr',
  /** The message's, for the names of countries. */
  language = 'en',
): DrawnComponents {
  const scale = (size: number) => `${Math.round((size * theme.baseFontSize) / 16)}px`;
  const fields = new Map<string, Field>();
  /** Stop the videos: one taken off the page would play on (clause 6.11). */
  const stops: (() => void)[] = [];
  /** The html documents loading. */
  const loading: Promise<boolean>[] = [];
  const drawContext: DrawContext = {
    theme,
    handlers,
    direction,
    language,
    scale,
    stops,
    loading,
    fields,
    textStyle,
    drawSpan,
  };
  const drawQuestion = questionControls(drawContext);
  return {
    element: draw(root, 'column'),
    fields,
    stop: () => stops.forEach((stop) => stop()),
    loaded: Promise.all(loading).then((all) => all.every(Boolean)),
  };

  /**
   * Makes `element` run `actions` when clicked, or activated with Enter or Space.
   * `onActivated` runs after that, unless the activation was ignored.
   */
  function makeActivatable(
    element: HTMLElement,
    componentId: string,
    actions: Action[],
    onActivated?: () => void,
  ): void {
    element.style.cursor = 'pointer';
    element.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (handlers.activate(componentId, actions)) {
        onActivated?.();
      }
    });
    if (element.tagName !== 'BUTTON' && element.tagName !== 'A') {
      element.setAttribute('tabindex', '0');
      element.setAttribute('role', 'button');
      // The same focus ring as a button's.
      interactive(element, undefined, 3);
      element.addEventListener('keydown', (event) => {
        // Keys pressed on a button inside it are the button's.
        if (event.target !== element) {
          return;
        }
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          handlers.activate(componentId, actions);
        }
      });
    }
  }

  /** How a child of `parent` takes its width and height (clause 7). */
  function applySize(
    element: HTMLElement,
    parent: 'row' | 'column' | 'stack',
    width: Size | undefined,
    height?: Size,
  ): void {
    const s = element.style;
    if (parent === 'row') {
      // A set width holds while its neighbours' words can still wrap (clause 7.4).
      s.flex =
        width === 'fill' ? '1 1 0' : width === 'fit' ? '0 100 auto' : `0 1 ${width}px`;
      s.minWidth = '0';
    } else if (width === 'fill') {
      s.alignSelf = 'stretch';
    } else if (width === 'fit') {
      // As wide as its content, even in a column that stretches the rest (the boards).
      s.width = 'max-content';
      s.maxWidth = '100%';
    } else if (typeof width === 'number') {
      s.width = `${width}px`;
      s.maxWidth = '100%';
    }
    if (typeof height === 'number') {
      s.height = `${height}px`;
      s.flexShrink = '0';
    } else if (height === 'fill' && parent === 'column') {
      s.flexGrow = '1';
    }
  }

  /**
   * Sizes a picture, video or line, which has no words to be as wide as: `own` is how
   * wide it is to `fit`. One narrower than its column sits at its `align`.
   */
  function applyMediaSize(
    element: HTMLElement,
    parent: 'row' | 'column' | 'stack',
    asked: Size | undefined,
    own: Size,
    align?: 'start' | 'center' | 'end',
  ): void {
    const width = asked === 'fit' ? own : (asked ?? 'fill');
    applySize(element, parent, width);
    if (width === 'fill') {
      if (parent === 'stack') {
        element.style.width = '100%';
      }
    } else if (align && parent === 'column') {
      element.style.alignSelf = FLEX[align]!;
    }
  }

  /**
   * A row of nothing but buttons stacks them when one's words don't fit on a line: each as
   * wide as the row, the primary first, for the keyboard and screen readers too
   * (correction 24).
   */
  function stackWhenTight(row: HTMLElement, components: Button[], gap: number): void {
    const buttons = [...row.children] as HTMLElement[];
    const isPrimary = (button: HTMLElement) =>
      (components[buttons.indexOf(button)]!.variant ?? 'primary') === 'primary';
    const primaryFirst = [
      ...buttons.filter(isPrimary),
      ...buttons.filter((button) => !isPrimary(button)),
    ];
    const { alignItems, width, height } = row.style;
    const flexes = buttons.map(({ style }) => style.flex);
    let stacked = false;
    const lay = (stack: boolean) => {
      Object.assign(row.style, {
        flexDirection: stack ? 'column' : 'row',
        alignItems: stack ? 'stretch' : alignItems,
        // One as wide as its buttons takes the width there is.
        width: stack && width === 'max-content' ? '100%' : width,
        height: stack ? '' : height,
      });
      (stack ? primaryFirst : buttons).forEach((button, index) => {
        Object.assign(button.style, {
          flex: stack ? '0 0 auto' : flexes[index],
          whiteSpace: stack ? 'normal' : 'nowrap',
          marginInlineStart: !stack && index ? `${gap}px` : '',
          marginTop: stack && index ? `${gap}px` : '',
        });
      });
    };
    onWidthChange(
      row,
      () => {
        lay(false);
        const given = buttons.map((button) => button.offsetWidth);
        // Each as wide as its words need.
        buttons.forEach(({ style }) => (style.flex = '0 0 auto'));
        const stack = buttons.some((button, i) => button.offsetWidth > given[i]! + 1);
        lay(stack);
        if (stack !== stacked) {
          stacked = stack;
          // Moving a focused button takes its focus.
          const { activeElement } = row.getRootNode() as ShadowRoot;
          row.append(...(stack ? primaryFirst : buttons));
          if (row.contains(activeElement)) {
            focusWithoutScrolling(activeElement as HTMLElement);
          }
        }
      },
      stops,
    );
  }

  /** A container's background, border, padding, shadow and opacity. */
  function boxStyle(component: Extract<Component, { type: 'row' | 'column' | 'stack' }>) {
    return {
      background: fill(component),
      'border-radius': px(component.borderRadius),
      ...paddingStyle(component.padding),
      ...effectStyle(component),
    };
  }

  /** Words styled as the component asks (clauses 6.4, 6.7, 6.8): only what it sets. */
  function textStyle(component: TextStyle): Style {
    return withoutUndefined({
      color: color(component.textColor),
      'font-family': component.fontFamily ? font(component.fontFamily) : undefined,
      'font-size': component.fontSize ? scale(component.fontSize) : undefined,
      'font-weight': component.fontWeight ? WEIGHTS[component.fontWeight] : undefined,
      'line-height': component.lineHeight ? String(component.lineHeight) : undefined,
      'letter-spacing':
        component.letterSpacing === undefined
          ? undefined
          : scale(component.letterSpacing),
      'text-transform': component.textTransform,
      'text-decoration-line':
        component.textDecoration === 'lineThrough'
          ? 'line-through'
          : component.textDecoration,
    });
  }

  function draw(component: Component, parent: 'row' | 'column' | 'stack'): HTMLElement {
    switch (component.type) {
      case 'row':
      case 'column': {
        const element = h('div', {
          display: 'flex',
          'flex-direction': component.type,
          'align-items': FLEX[component.align ?? 'stretch'],
          'justify-content': FLEX[component.justify ?? 'start'],
          overflow: component.borderRadius ? 'hidden' : undefined,
          ...boxStyle(component),
        });
        // One with no width of its own sits in a column at that column's `align`.
        const own = parent === 'column' && hugsContent(component) ? undefined : 'fill';
        applySize(element, parent, component.width ?? own, component.height);
        component.children.forEach((child, index) => {
          const drawn = draw(child, component.type);
          // Flexbox gap needs Chrome 84, so the space goes before each child but the first.
          if (index > 0 && component.gap) {
            drawn.style.setProperty(
              component.type === 'row' ? 'margin-inline-start' : 'margin-top',
              `${component.gap}px`,
            );
          }
          // A link's words line up with the text around it: the room at its side, which
          // can be tapped too, reaches past them into the column's padding (correction 24).
          if (component.type === 'column' && isPlainLink(child)) {
            const { align, padding = 0 } = component;
            if (align !== 'center') {
              const end = align === 'end';
              const side = Array.isArray(padding) ? padding[end ? 1 : 3]! : padding;
              // Less than the padding, which leaves room for the focus ring.
              const room = Math.max(0, Math.min(side - 5, 16));
              const edge = end ? 'inline-end' : 'inline-start';
              drawn.style.setProperty(`margin-${edge}`, `-${room}px`);
              drawn.style.setProperty(`padding-${edge}`, `${room}px`);
              drawn.style.textAlign = end ? 'end' : 'start';
              drawn.style.maxWidth = `calc(100% + ${room}px)`;
            }
          }
          element.append(drawn);
          // A scrolling row's children keep their own widths (correction 20).
          if (component.scrollable) {
            // A picture's own `width` is its file's.
            const width =
              'displayWidth' in child && typeof child.displayWidth === 'number'
                ? child.displayWidth
                : 'width' in child
                  ? child.width
                  : undefined;
            drawn.style.flex = `0 0 ${typeof width === 'number' ? `${width}px` : 'auto'}`;
          }
        });
        if (component.scrollable) {
          element.style.overflowX = 'auto';
        } else if (component.type === 'row' && component.children.every(isButton)) {
          stackWhenTight(element, component.children, component.gap ?? 0);
        }
        if (component.actions) {
          makeActivatable(element, component.id!, component.actions);
          element.setAttribute('aria-label', component.label!);
        }
        return element;
      }
      case 'stack': {
        const [inline, block] = STACK[component.align ?? 'topStart']!;
        const element = h('div', {
          display: 'grid',
          overflow: 'hidden',
          ...boxStyle(component),
        });
        applySize(element, parent, 'fill');
        component.children.forEach((child, index) => {
          const drawn = draw(child, 'stack');
          drawn.style.gridArea = '1/1';
          // Each over the ones before it: a picture is positioned, so the rest must be too.
          drawn.style.position = drawn.style.position || 'relative';
          if (index > 0) {
            drawn.style.justifySelf = inline;
            drawn.style.alignSelf = block;
          }
          element.append(drawn);
        });
        return element;
      }
      case 'text': {
        const variant = component.variant ?? 'body';
        const [size, weight, lineHeight] = VARIANTS[variant]!;
        const isHeading = variant === 'title' || variant === 'heading';
        const element = h(isHeading ? (variant === 'title' ? 'h2' : 'h3') : 'p', {
          'font-size': scale(size),
          'font-weight': String(weight),
          'line-height': String(lineHeight),
          'font-family': 'inherit',
          // The theme's heading and muted colours where it has them (clause 8.2).
          color: isHeading
            ? 'var(--k-heading,var(--k-text))'
            : variant === 'caption'
              ? 'var(--k-mutedText,var(--k-text-65))'
              : 'var(--k-text)',
          // What the text sets overrides the variant's (clause 6.4).
          ...textStyle(component),
          'text-align': component.align ?? 'start',
          'white-space': 'pre-wrap',
          ...(component.maxLines
            ? {
                display: '-webkit-box',
                '-webkit-box-orient': 'vertical',
                '-webkit-line-clamp': String(component.maxLines),
                overflow: 'hidden',
              }
            : {}),
        });
        if (component.text !== undefined) {
          element.textContent = component.text;
        } else {
          for (const span of component.spans ?? []) {
            element.append(drawSpan(span, component.id));
          }
        }
        // In a row, text is as wide as its words; in a column, as wide as the column.
        applySize(element, parent, parent === 'row' ? 'fit' : 'fill');
        if (parent === 'row') {
          // Text gives way long before its neighbours do, but never below its longest
          // word: a button beside it shortens its label instead (correction 20).
          element.style.flexShrink = '1000000';
          element.style.minWidth = '';
        }
        return element;
      }
      case 'image': {
        const element = h('div', {
          position: 'relative',
          overflow: 'hidden',
          'border-radius': px(component.borderRadius),
          // Reserves the drawn size before the image loads (clause 6.5), faintly filled
          // until it has.
          height: px(component.displayHeight),
          background: 'var(--k-text-8)',
          ...effectStyle(component),
        });
        applyMediaSize(
          element,
          parent,
          component.displayWidth,
          component.width,
          component.align,
        );
        if (!component.displayHeight) {
          // A percentage of the image's own width: padding on the element itself would be
          // a percentage of its parent's.
          element.append(
            h('div', { 'padding-top': `${(component.height / component.width) * 100}%` }),
          );
        }
        const picture = h('picture');
        const dark = component.darkSrc
          ? (h('source', {}, { srcset: component.darkSrc }) as HTMLSourceElement)
          : undefined;
        if (dark) {
          const useMode = () => {
            dark.media = handlers.colorMode.isDark() ? 'all' : 'not all';
          };
          useMode();
          stops.push(handlers.colorMode.follow(useMode));
          picture.append(dark);
        }
        const image = h(
          'img',
          {
            position: 'absolute',
            ...COVER_STYLE,
            'object-fit': component.displayHeight ? (component.fit ?? 'cover') : 'fill',
          },
          { src: component.src, alt: component.alt ?? '' },
        );
        image.addEventListener('load', () => (element.style.background = ''), {
          once: true,
        });
        if (component.tintColor) {
          const fit = image.style.objectFit;
          paintIn(
            image,
            component.src,
            color(component.tintColor)!,
            fit === 'fill' ? '100% 100%' : fit,
          );
        }
        if (component.decorative) {
          image.setAttribute('aria-hidden', 'true');
        }
        const failed = () => {
          // Dark mode's own picture failed: the light one shows instead.
          if (dark?.parentNode && dark.media === 'all') {
            dark.remove();
            return;
          }
          image.removeEventListener('error', failed);
          // The reserved area shows the description instead, or stays empty.
          picture.remove();
          if (component.alt) {
            element.style.background = 'var(--k-accent-12)';
            const alt = h('p', {
              position: 'absolute',
              ...COVER_STYLE,
              display: 'flex',
              'align-items': 'center',
              'justify-content': 'center',
              'text-align': 'center',
              padding: '16px',
              'font-size': scale(14),
              'line-height': '1.43',
              color: 'var(--k-mutedText,var(--k-text))',
            });
            alt.textContent = component.alt;
            element.append(alt);
          }
          handlers.imageFailed();
        };
        image.addEventListener('error', failed);
        picture.append(image);
        element.append(picture);
        if (component.actions) {
          makeActivatable(element, component.id!, component.actions);
          element.setAttribute('aria-label', component.alt ?? '');
        }
        return element;
      }
      case 'divider': {
        const element = h('div', {
          height: px(component.thickness ?? 1),
          'flex-shrink': '0',
          // A thin line in the theme's divider colour, a thick one the text at 50%.
          background:
            color(component.color) ??
            ((component.thickness ?? 1) >= 2
              ? 'var(--k-text-50)'
              : 'var(--k-divider,var(--k-text-15))'),
        });
        applyMediaSize(element, parent, component.width, 'fill', component.align);
        return element;
      }
      case 'list': {
        const element = h(component.style === 'numbered' ? 'ol' : 'ul', {
          'font-size': scale(16),
          'line-height': '1.4',
          color: 'var(--k-text)',
          'padding-inline-start': '1.4em',
          ...textStyle(component),
        });
        component.items.forEach((item, index) => {
          const entry = h('li', {
            'white-space': 'pre-wrap',
            'margin-top': index > 0 ? '8px' : undefined,
          });
          entry.textContent = item;
          element.append(entry);
        });
        applySize(element, parent, parent === 'row' ? 'fit' : 'fill');
        return element;
      }
      case 'countdown':
        return drawCountdown(component, parent);
      case 'progress': {
        const { value, max, height } = component;
        const full = value >= max;
        const round = { height: `${height}px`, 'border-radius': `${height / 2}px` };
        const track = h(
          'div',
          {
            ...round,
            background:
              color(component.trackColor) ?? 'var(--k-divider,var(--k-text-15))',
            overflow: 'hidden',
          },
          {
            role: 'progressbar',
            'aria-label': component.label,
            'aria-valuemin': '0',
            'aria-valuemax': String(max),
            'aria-valuenow': String(Math.min(value, max)),
          },
        );
        const filled = color(component.color) ?? 'var(--k-accent)';
        track.append(
          h('div', {
            ...round,
            // A value above max draws full.
            width: `${Math.min(value / max, 1) * 100}%`,
            background: full ? (color(component.fullColor) ?? filled) : filled,
          }),
        );
        applySize(track, parent, 'fill');
        return track;
      }
      case 'tabs': {
        // A segmented switch above the panel showing (correction 20).
        const element = h('div', { display: 'flex', 'flex-direction': 'column' });
        const list = h(
          'div',
          {
            display: 'flex',
            padding: '3px',
            'border-radius': '10px',
            background: ACCENT_SOFT_COLOR,
          },
          { role: 'tablist' },
        );
        const ids = component.tabs.map(() => `k-tab-${++tabListCount}`);
        const panels = component.tabs.map(({ children }, index) => {
          const panel = h(
            'div',
            { display: 'flex', 'flex-direction': 'column', 'margin-top': '10px' },
            {
              role: 'tabpanel',
              id: `${ids[index]}-panel`,
              'aria-labelledby': ids[index]!,
            },
          );
          children.forEach((child, at) => {
            const drawn = draw(child, 'column');
            if (at > 0) {
              drawn.style.marginTop = '10px';
            }
            panel.append(drawn);
          });
          return panel;
        });
        const tabs = component.tabs.map(({ label }, index) => {
          const tab = h(
            'button',
            {
              flex: '1 1 0',
              'min-width': '0',
              'min-height': '36px',
              padding: '4px 8px',
              'border-radius': '8px',
              'font-size': scale(14),
              'font-weight': '600',
              transition: 'background-color .12s, color .12s',
            },
            {
              type: 'button',
              role: 'tab',
              id: ids[index]!,
              'aria-controls': `${ids[index]}-panel`,
            },
          );
          tab.textContent = label;
          tab.addEventListener('click', () => show(index, false));
          return tab;
        });
        // Arrow keys move between the tabs, and only the one showing is in the tab order.
        list.addEventListener('keydown', (event) => {
          const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
          if (step) {
            const count = tabs.length;
            const rtl = direction === 'rtl' ? -1 : 1;
            show((shown + step * rtl + count) % count, true);
          }
        });
        const { key } = component;
        let shown = shownTabIndex(component, handlers.entry(key));
        const show = (index: number, focus: boolean) => {
          if (index !== shown) {
            handlers.keep(key, [index]);
          }
          shown = index;
          tabs.forEach((tab, at) => {
            const on = at === index;
            tab.setAttribute('aria-selected', String(on));
            tab.tabIndex = on ? 0 : -1;
            tab.style.background = on ? 'var(--k-background)' : 'transparent';
            tab.style.boxShadow = on ? '0 1px 2px rgba(0,0,0,.12)' : 'none';
            tab.style.color = on
              ? 'var(--k-text)'
              : 'var(--k-mutedText,var(--k-text-65))';
            panels[at]!.style.display = on ? 'flex' : 'none';
          });
          if (focus) {
            tabs[index]!.focus();
          }
        };
        show(shown, false);
        list.append(...tabs);
        element.append(list, ...panels);
        applySize(element, parent, 'fill');
        return element;
      }
      case 'spacer': {
        const element = h('div', { 'flex-shrink': '0' });
        if (parent === 'row') {
          element.style.width = px(component.height)!;
        } else {
          element.style.height = px(component.height)!;
        }
        return element;
      }
      case 'button': {
        const variant = component.variant ?? 'primary';
        const element = h(
          'button',
          {
            'min-height': '48px',
            'min-width': '48px',
            // Room above and below for words that wrap at a large text size. A link in a
            // row has none at its sides, so its words line up with the text.
            padding: variant === 'link' && parent === 'row' ? '6px 0' : '6px 16px',
            'font-size': `${theme.baseFontSize}px`,
            'font-weight': '600',
            'line-height': '1.4',
            'text-align': 'center',
            'border-radius': px(component.borderRadius ?? theme.borderRadius),
            background: variant === 'primary' ? 'var(--k-accent)' : 'none',
            color: variant === 'primary' ? 'var(--k-buttonText)' : 'var(--k-accent)',
            border: variant === 'secondary' ? '1px solid var(--k-accent)' : undefined,
            // What the button sets overrides the variant's (clause 6.7).
            ...withoutUndefined({ background: color(component.backgroundColor) }),
            ...paddingStyle(component.padding),
            ...textStyle(component),
            ...effectStyle(component),
            transition: 'box-shadow .12s, background-color .12s',
          },
          { type: 'button' },
        );
        element.textContent = component.text;
        tintOnInteraction(
          element,
          variant === 'primary' || component.backgroundColor ? 'filled' : 'accent',
          'transparent',
          3,
          // A link also underlines under the pointer, unless it sets its own line.
          variant === 'link' && !component.textDecoration
            ? ({ hover }) => (element.style.textDecorationLine = hover ? 'underline' : '')
            : undefined,
        );
        applySize(element, parent, component.width ?? 'fit');
        // In a row, a fitted button keeps its label on one line. Text beside it wraps
        // first (see the text case); past that the label ends in "…".
        if (parent === 'row' && (component.width ?? 'fit') === 'fit') {
          Object.assign(element.style, {
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
          });
        }
        makeActivatable(
          element,
          component.id!,
          component.actions,
          component.actions.some(({ type }) => type === 'copyText')
            ? prepareCopiedTick(element)
            : undefined,
        );
        return element;
      }
      case 'html': {
        const element = drawHtml(drawContext, component);
        applySize(element, parent, 'fill');
        return element;
      }
      case 'video': {
        const element = drawVideo(drawContext, component);
        applyMediaSize(element, parent, component.displayWidth, component.width);
        return element;
      }
      default: {
        const element = drawQuestion(component);
        applySize(element, parent, 'fill');
        return element;
      }
    }
  }

  /**
   * Returns what shows a tick beside the button's words for 2 seconds, for when it copies:
   * the same in any language, and its words stay its name.
   */
  function prepareCopiedTick(button: HTMLElement): () => void {
    const tick = svg(TICK, 18, 2.5);
    tick.style.verticalAlign = '-3px';
    tick.style.marginInlineStart = '6px';
    let timer: ReturnType<typeof setTimeout> | undefined;
    stops.push(() => clearTimeout(timer));
    return () => {
      clearTimeout(timer);
      button.append(tick);
      timer = setTimeout(() => tick.remove(), 2_000);
    };
  }

  function drawSpan(span: Span, componentId: string | undefined): HTMLElement {
    const element = h(span.actions ? 'a' : 'span', {
      'font-weight': span.bold ? '700' : undefined,
      'font-style': span.italic ? 'italic' : undefined,
      color:
        color(span.textColor) ??
        (span.actions ? 'var(--k-link,var(--k-accent))' : undefined),
      'text-decoration': span.actions ? 'underline' : undefined,
      'border-radius': span.actions ? '4px' : undefined,
    });
    element.textContent = span.text;
    if (span.actions) {
      element.setAttribute('href', '#');
      // Under the pointer its underline thickens; pressed, it's tinted.
      interactive(element, ({ hover, pressed }) => {
        element.style.textDecorationThickness = hover || pressed ? '2px' : '';
        element.style.backgroundColor = pressed ? 'var(--k-accent-16)' : '';
      });
      // For a span, the report names its text component (clause 15.2).
      makeActivatable(element, componentId!, span.actions);
    }
    return element;
  }

  /**
   * A number and its word for each unit, ticking each second until zero, when it hides
   * or closes the message (clause 6.13). The largest unit shown holds what is above it:
   * hours alone count past 24.
   */
  function drawCountdown(
    countdown: Extract<Component, { type: 'countdown' }>,
    parent: 'row' | 'column' | 'stack',
  ): HTMLElement {
    const element = h('div', {
      display: 'flex',
      'justify-content': FLEX[countdown.align]!,
      color: 'var(--k-text)',
      ...textStyle(countdown),
    });
    element.setAttribute('role', 'timer');
    // Every box as wide as the widest, sized by its content rather than stretched.
    const boxes = h('div', {
      display: 'grid',
      'grid-auto-flow': 'column',
      'grid-auto-columns': '1fr',
      'column-gap': '8px',
    });
    element.append(boxes);
    const numbers = countdown.units.map((unit) => {
      const number = h('span', {
        display: 'block',
        'font-size': countdown.fontSize ? scale(countdown.fontSize) : scale(24),
        'font-weight': countdown.fontWeight ? WEIGHTS[countdown.fontWeight] : '700',
        'font-variant-numeric': 'tabular-nums',
        'line-height': '1.17',
      });
      const word = h('span', {
        display: 'block',
        'font-size': scale(12),
        'line-height': '1.33',
        opacity: '.75',
      });
      word.textContent = countdown.labels[unit];
      // A box in the theme's accentSoft for each unit (the 21 December boards).
      const cell = h('div', {
        'min-width': '56px',
        padding: '6px 8px',
        'text-align': 'center',
        background: ACCENT_SOFT_COLOR,
        'border-radius': '10px',
      });
      cell.append(number, word);
      boxes.append(cell);
      return number;
    });
    const SECONDS = { days: 86_400, hours: 3_600, minutes: 60, seconds: 1 };
    const tick = () => {
      let left = Math.max(Math.ceil((countdown.endsAt - Date.now()) / 1000), 0);
      countdown.units.forEach((unit, index) => {
        const value = Math.floor(left / SECONDS[unit]);
        left -= value * SECONDS[unit];
        numbers[index]!.textContent = String(value).padStart(2, '0');
      });
      if (countdown.endsAt <= Date.now()) {
        clearInterval(timer);
        if (countdown.atZero === 'dismiss') {
          // After drawing, and any html has loaded: a countdown already over closes the
          // message once it is up, unless its step has gone.
          setTimeout(() => {
            void Promise.all(loading).then(() =>
              setTimeout(() => !stopped && handlers.countdownEnded()),
            );
          });
        } else {
          element.style.display = 'none';
        }
      }
    };
    let stopped = false;
    const timer = setInterval(tick, 1000);
    stops.push(() => {
      stopped = true;
      clearInterval(timer);
    });
    tick();
    applySize(element, parent, parent === 'row' ? 'fit' : 'fill');
    return element;
  }
}
