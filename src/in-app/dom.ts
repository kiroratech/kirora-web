// What everything Kirora draws is made with, messages and the inbox alike: elements with
// their styles, colours, fonts, shadows, icons, motion, and how controls answer the pointer
// and keys.

import type { Delivery, Effects, Gradient } from './delivery.js';

export const WEIGHTS = {
  regular: '400',
  medium: '500',
  semibold: '600',
  bold: '700',
} as const;

/** Clause 6.2's shadows: soft, lifting the box off what is behind it. */
export const SHADOWS = {
  none: undefined,
  small: '0 1px 2px rgba(10,14,24,.08),0 1px 3px rgba(10,14,24,.06)',
  medium: '0 4px 12px rgba(10,14,24,.12),0 1px 3px rgba(10,14,24,.06)',
  large: '0 12px 32px rgba(10,14,24,.18),0 2px 6px rgba(10,14,24,.08)',
} as const;

/** A style with the properties left undefined dropped, so merged after it overrides only what it sets. */
export function withoutUndefined(style: Style): Style {
  return Object.fromEntries(
    Object.entries(style).filter(([, value]) => value !== undefined),
  );
}

/** A box's own border, shadow and opacity (clause 6.2), over what it draws by default. */
export function effectStyle(component: Effects & { borderColor?: string }): Style {
  const width = component.borderWidth ?? (component.borderColor ? 1 : undefined);
  return withoutUndefined({
    border:
      width === undefined
        ? undefined
        : width === 0
          ? 'none'
          : `${width}px ${component.borderStyle ?? 'solid'} ${color(component.borderColor) ?? 'currentColor'}`,
    'box-shadow': component.shadow ? SHADOWS[component.shadow] : undefined,
    opacity: component.opacity === undefined ? undefined : String(component.opacity),
  });
}

const SYSTEM_FONT =
  'system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif';
/** The edge of a field or an option: the theme's `border`, or the text colour at 50%. */
export const BORDER_COLOR = 'var(--k-border,var(--k-text-50))';
/**
 * The edge of a field, or an option's mark: the error colour while its question has a
 * problem (10.2), which sets `--k-edge`.
 */
export const EDGE_COLOR = `var(--k-edge,${BORDER_COLOR})`;
/** A chosen option's fill: the theme's `accentSoft`, or the accent at 12%. */
export const ACCENT_SOFT_COLOR = 'var(--k-accentSoft,var(--k-accent-12))';
const MONOSPACE = 'ui-monospace,"SF Mono",Menlo,Consolas,"Liberation Mono",monospace';

export type Style = Partial<Record<string, string>>;

/**
 * What every element starts with. Styles are set on each element, never in a `<style>`
 * element, which a site's CSP without `'unsafe-inline'` in `style-src` would block.
 */
const BASE_STYLE: Style = {
  // Padding inside the width: the backdrop's 24 px keeps the modal within the viewport.
  'box-sizing': 'border-box',
  margin: '0',
  'overflow-wrap': 'break-word',
};
/** Fills the positioned parent: `inset` is newer than Chrome 87, so it's spelt out. */
export const COVER_STYLE: Style = { top: '0', left: '0', width: '100%', height: '100%' };
const BUTTON_STYLE: Style = {
  font: 'inherit',
  color: 'inherit',
  background: 'none',
  border: '0',
  padding: '0',
  cursor: 'pointer',
};

export function h(
  tag: string,
  style: Style = {},
  attributes: Record<string, string> = {},
): HTMLElement {
  const element = document.createElement(tag);
  // The defaults first, so a style left undefined keeps its default.
  for (const styles of tag === 'button'
    ? [BASE_STYLE, BUTTON_STYLE, style]
    : [BASE_STYLE, style]) {
    for (const [name, value] of Object.entries(styles)) {
      if (value !== undefined) {
        element.style.setProperty(name, value);
      }
    }
  }
  for (const [name, value] of Object.entries(attributes)) {
    element.setAttribute(name, value);
  }
  return element;
}

export const px = (value: number | undefined): string | undefined =>
  value === undefined ? undefined : `${value}px`;
/** A theme colour by its variable, or an exact `#RRGGBB` as it is (clause 8.1). */
export const color = (value: string | undefined): string | undefined =>
  value ? (value.startsWith('#') ? value : `var(--k-${value})`) : undefined;

/**
 * A container's fill: its gradient, if it has one, over its colour (correction 16), which
 * shows where the gradient is see-through.
 */
export const fill = (
  {
    backgroundColor,
    backgroundGradient,
  }: { backgroundColor?: string; backgroundGradient?: Gradient },
  fallback?: string,
): string | undefined => {
  const under = color(backgroundColor) ?? fallback;
  if (!backgroundGradient) {
    return under;
  }
  const { angle, stops } = backgroundGradient;
  const gradient = `linear-gradient(${angle}deg,${stops
    .map(({ color: stop, at }) => `${color(stop)} ${at}%`)
    .join(',')})`;
  return under ? `${gradient},${under}` : gradient;
};

/**
 * A font family, then the system's. Only the name's own characters: a quote, backslash
 * or line break can't end the value.
 */
export const font = (family: string | undefined): string =>
  family === 'monospace'
    ? MONOSPACE
    : family
      ? `"${family.replace(/["\\\r\n]/g, '')}",${SYSTEM_FONT}`
      : SYSTEM_FONT;

/**
 * The colour of a gradient drawn `width` by `height`, at `x`, `y` from its top left, as
 * `#RRGGBB`. Where the gradient is see-through, `under` shows. Stops and `under` are hex.
 */
export function gradientColorAt(
  { angle, stops }: Gradient,
  under: string,
  width: number,
  height: number,
  x: number,
  y: number,
): string {
  const across = Math.sin((angle * Math.PI) / 180);
  const down = -Math.cos((angle * Math.PI) / 180);
  // As CSS draws it: long enough for the corners to get the first and last colours.
  const length = Math.abs(width * across) + Math.abs(height * down);
  const along = (x - width / 2) * across + (y - height / 2) * down;
  const position = length ? 50 + (along / length) * 100 : 0;
  // Red, green and blue multiplied by the opacity, then the opacity, as CSS mixes them.
  const channels = (hex: string) => {
    const opacity = hex.length === 9 ? parseInt(hex.slice(7), 16) / 255 : 1;
    return [1, 3, 5]
      .map((at) => parseInt(hex.slice(at, at + 2), 16) * opacity)
      .concat(opacity);
  };
  let previous = stops[0]!;
  let mixed = channels(previous.color);
  for (const stop of stops) {
    // A stop placed before the one ahead of it counts as at the same place.
    const at = Math.max(stop.at, previous.at);
    if (position <= previous.at) {
      break;
    }
    const share = position < at ? (position - previous.at) / (at - previous.at) : 1;
    const from = channels(previous.color);
    mixed = channels(stop.color).map((to, index) => {
      return from[index]! + (to - from[index]!) * share;
    });
    previous = { color: stop.color, at };
  }
  const [r, g, b] = channels(under.slice(0, 7)).map((channel, index) =>
    Math.round(mixed[index]! + channel * (1 - mixed[3]!)),
  );
  return `#${[r, g, b].map((channel) => channel!.toString(16).padStart(2, '0')).join('')}`;
}

/** The WCAG contrast ratio of two `#RRGGBB` colours. */
export function contrast(one: string, other: string): number {
  const luminance = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((at) => {
      const channel = parseInt(hex.slice(at, at + 2), 16) / 255;
      return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const [light, darker] = [luminance(one), luminance(other)].sort((a, b) => b - a);
  return (light! + 0.05) / (darker! + 0.05);
}

/**
 * The theme's colours as variables for the light or dark mode (clause 8.2), with the
 * text colour at 50% for borders and 65% for placeholders (clause 8.4), and the tints
 * that show a control under the pointer, pressed or selected.
 */
export function colorVariables(theme: Theme, dark: boolean): [string, string][] {
  const mode = dark ? 'dark' : 'light';
  const faded = (name: string, percent: number): [string, string] => {
    const hex = theme.colors[name]![mode];
    const alpha =
      ((hex.length === 9 ? parseInt(hex.slice(7), 16) / 255 : 1) * percent) / 100;
    return [
      `--k-${name}-${percent}`,
      `${hex.slice(0, 7)}${Math.round(alpha * 255)
        .toString(16)
        .padStart(2, '0')}`,
    ];
  };
  return [
    ...Object.entries(theme.colors).map(([name, pair]): [string, string] => [
      `--k-${name}`,
      pair[mode],
    ]),
    ...[4, 8, 10, 15, 20, 50, 65].map((percent) => faded('text', percent)),
    ...[4, 8, 12, 16, 35].map((percent) => faded('accent', percent)),
  ];
}

/** Whether `element` has focus from the keyboard, where the browser can tell. */
function keyboardFocused(element: Element): boolean {
  try {
    return element.matches(':focus-visible');
  } catch {
    // Older browsers: a ring for every focus beats none.
    return true;
  }
}

/** How a control looks now. */
type ControlState = { hover: boolean; pressed: boolean; focus: boolean };

/**
 * Calls `paint` whenever `element` comes under the pointer, is pressed, or gains or loses
 * keyboard focus, and draws the focus ring. Done in script: `:hover` and `:focus-visible`
 * need a style sheet, which a site's CSP may block.
 */
export function interactive(
  element: HTMLElement,
  paint: (state: ControlState) => void = () => undefined,
  /**
   * Where the focus ring is drawn: 2 outside a control, 3 outside a button, or inside
   * where it'd be cut off.
   */
  ringOffset = 2,
): void {
  const state: ControlState = { hover: false, pressed: false, focus: false };
  const update = (change: Partial<ControlState>) => {
    Object.assign(state, change);
    // In the text colour, which shows on any fill, even the accent's.
    element.style.outline = state.focus ? '2px solid var(--k-text)' : 'none';
    element.style.outlineOffset = `${ringOffset}px`;
    paint(state);
  };
  // A touch screen has no pointer to hover with: only a mouse or pen shows it.
  element.addEventListener('pointerenter', (event) =>
    update({ hover: event.pointerType !== 'touch' }),
  );
  element.addEventListener('pointerleave', () =>
    update({ hover: false, pressed: false }),
  );
  element.addEventListener('pointerdown', () => update({ pressed: true }));
  element.addEventListener('pointerup', () => update({ pressed: false }));
  element.addEventListener('pointercancel', () => update({ pressed: false }));
  element.addEventListener('focus', () => update({ focus: keyboardFocused(element) }));
  element.addEventListener('blur', () => update({ focus: false }));
  // Instead of the browser's own ring, which may not match the theme.
  element.style.outline = 'none';
}

/**
 * How a control shows the pointer and a press: a filled one takes 10% or 20% of the
 * text colour over its fill (darker in light mode, lighter in dark), under its own
 * shadow (clause 6.2); an outline or a link a faint accent; an icon a faint grey. `rest`
 * is its background otherwise.
 */
export function tintOnInteraction(
  element: HTMLElement,
  kind: 'filled' | 'accent' | 'grey',
  rest = 'transparent',
  ringOffset?: number,
  /** Anything more it shows, such as a link's underline. */
  more?: (state: ControlState) => void,
): void {
  const shadow = element.style.boxShadow;
  interactive(
    element,
    (state) => {
      more?.(state);
      const { hover, pressed } = state;
      const level = pressed ? 2 : hover ? 1 : 0;
      if (kind === 'filled') {
        // Pressed: black at 20% over the fill, in both modes (the Blocks board).
        const over = `inset 0 0 0 999px ${level === 2 ? 'rgba(0,0,0,.2)' : 'var(--k-text-10)'}`;
        element.style.boxShadow = !level ? shadow : shadow ? `${over}, ${shadow}` : over;
      } else {
        const accent = kind === 'accent';
        const amount = level === 2 ? (accent ? 16 : 15) : 8;
        element.style.backgroundColor = level
          ? `var(--k-${accent ? 'accent' : 'text'}-${amount})`
          : rest;
      }
    },
    ringOffset,
  );
}

/**
 * Calls `lay` with `element`'s width once it's in the page, before it's painted, and as
 * its parent's width changes, until `stops` run. Not as its own does: what it holds may
 * change that, such as a button's tick once it copies.
 */
export function onWidthChange(
  element: HTMLElement,
  lay: (width: number) => void,
  stops: (() => void)[],
): void {
  let laid = 0;
  let frame = 0;
  queueMicrotask(() => {
    const parent = element.parentElement;
    const update = () => {
      // Nothing to measure while it's hidden, such as in a tab not showing.
      if (parent?.clientWidth && parent.clientWidth !== laid) {
        lay(element.clientWidth);
        laid = parent.clientWidth;
      }
    };
    update();
    if (parent && typeof ResizeObserver === 'function') {
      // In a frame of its own: changing sizes inside the observer raises an error on the
      // page.
      const observer = new ResizeObserver(() => {
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(update);
      });
      observer.observe(parent);
      stops.push(() => {
        observer.disconnect();
        cancelAnimationFrame(frame);
      });
    }
  });
}

/** Seen only by assistive technology. */
export const VISUALLY_HIDDEN: Style = {
  position: 'absolute',
  width: '1px',
  height: '1px',
  overflow: 'hidden',
  clip: 'rect(0 0 0 0)',
};

/** How long messages and the inbox take to come in, and how. */
export const TRANSITION_MS = 250;
/** With less motion asked for: a short fade, and nothing moves. */
export const REDUCED_MOTION_MS = 150;
export const ENTER_EASING = 'cubic-bezier(.2,0,0,1)';
export const prefersReducedMotion = (): boolean =>
  matchMedia('(prefers-reduced-motion: reduce)').matches;

export type Theme = Delivery['theme'];

/**
 * Draws `image` as its own shape in `paint`, keeping each pixel's alpha (format 6.21): its
 * box takes the colour, the image masks it, and the picture itself moves out of sight.
 */
export function paintIn(
  image: HTMLElement,
  src: string,
  paint: string,
  size: string,
): void {
  const mask = `url("${src.replace(/"/g, '%22')}") center/${size} no-repeat`;
  image.style.setProperty('-webkit-mask', mask);
  image.style.setProperty('mask', mask);
  image.style.background = paint;
  image.style.objectPosition = '-99999px 0';
}

/** Icons drawn in more than one place. */
export const TICK = 'M5 12.5l4.5 4.5L19 7.5';
export const CROSS = 'M7 7l10 10M17 7L7 17';
export const ALERT = 'M12 8v5M12 16.5v.5M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0z';

/** A 24-unit icon of one path. */
export function svg(path: string, size = 24, stroke = 2, fill = 'none'): SVGSVGElement {
  const namespace = 'http://www.w3.org/2000/svg';
  const icon = document.createElementNS(namespace, 'svg');
  const shape = document.createElementNS(namespace, 'path');
  shape.setAttribute('d', path);
  icon.setAttribute('viewBox', '0 0 24 24');
  icon.setAttribute('aria-hidden', 'true');
  // A line drawing in the text's colour, unless told otherwise.
  for (const [name, value] of Object.entries({
    width: size,
    height: size,
    fill,
    stroke: 'currentColor',
    'stroke-width': stroke,
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
  })) {
    icon.setAttribute(name, String(value));
  }
  icon.append(shape);
  return icon;
}

/** Inner space: one number, or top, end, bottom and start. */
export function paddingStyle(padding: number | number[] | undefined): Style {
  if (padding === undefined) {
    return {};
  }
  const [top, end, bottom, start] = Array.isArray(padding)
    ? padding
    : [padding, padding, padding, padding];
  return {
    'padding-top': px(top),
    'padding-bottom': px(bottom),
    'padding-inline-end': px(end),
    'padding-inline-start': px(start),
  };
}

/**
 * As narrow as a phone (clause 5.3): messages and the inbox fill the screen's width.
 */
export const isNarrow = (): boolean => innerWidth <= 640;
