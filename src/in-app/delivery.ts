// A delivery as the Message Format Specification (format 1.0) defines it, and the checks
// clause 14.2 asks for on receipt: every component and action is checked here, so the code
// that draws and runs them can trust them. What this SDK can't draw is replaced by its
// fallback, or the delivery is unsupported (clause 13.3).

import type { Log } from '../utils/log.js';
import { utf8Length } from '../utils/utf8.js';

/** The highest format this SDK draws, sent at Connect (clause 13.1). */
export const FORMAT = '1.0';

type ColorPair = { light: string; dark: string };

type Theme = {
  colors: Record<string, ColorPair>;
  fontFamily?: string;
  baseFontSize: number;
  borderRadius: number;
};

export type Action =
  /** `answerParameters`: answers added to the link, by parameter name (correction 25). */
  | {
      type: 'openUrl';
      url: string;
      answerParameters?: { name: string; questionId: string }[];
    }
  | { type: 'dismiss' }
  | { type: 'track'; name: string; properties?: Record<string, unknown> }
  /** `valueQuestionId`: the question whose answer is the value, when it has one. */
  | { type: 'performAction'; action: string; value?: string; valueQuestionId?: string }
  | { type: 'goToStep'; stepId: string; branches?: { when: Condition; stepId: string }[] }
  | { type: 'back' }
  | { type: 'submit' }
  | { type: 'requestPushPermission'; marketingConsent: boolean }
  /** Puts `text` on the clipboard, such as an offer's code. */
  | { type: 'copyText'; text: string }
  /** Asks for an app store review where there is one: nothing on the web. */
  | { type: 'requestReview' }
  /** Saved by Kirora when it receives the click (clause 9.9): nothing for the SDK to do. */
  | { type: 'setAttribute'; name: string; value: string | number | boolean }
  /** Closes it until Kirora shows it again, after `ms` (correction 16). */
  | { type: 'snooze'; ms: number }
  /** Closes it, and Kirora shows another message in its place (correction 16). */
  | { type: 'showMessage' }
  /** Sends `completed` with the answers so far, without closing (correction 16). */
  | { type: 'complete' };

/** A comparison with one answer, or a group of them (clause 10.3). */
type Condition =
  | { questionId: string; operator: Operator; value?: string | number | boolean }
  | { all: Condition[] }
  | { any: Condition[] };

type Operator = 'exists' | 'equals' | 'lte' | 'gte' | 'contains';

/** A linear gradient, drawn over `backgroundColor` (correction 16). */
export type Gradient = { angle: number; stops: { color: string; at: number }[] };

/** A size (clause 2.3): `fit`, `fill` or layout units. */
export type Size = 'fit' | 'fill' | number;

type Box = {
  padding?: number | number[];
  backgroundColor?: string;
  borderColor?: string;
  borderRadius?: number;
} & Effects;

/** A box's edge and depth (clause 6.2). */
export type Effects = {
  borderWidth?: number;
  borderStyle?: 'solid' | 'dashed';
  shadow?: 'none' | 'small' | 'medium' | 'large';
  opacity?: number;
};

/** What a countdown can show, largest first. */
const COUNTDOWN_UNITS = ['days', 'hours', 'minutes', 'seconds'] as const;
type CountdownUnit = (typeof COUNTDOWN_UNITS)[number];

/** How a component's words look (clauses 6.4, 6.7, 6.8); the theme's when absent. */
export type TextStyle = {
  textColor?: string;
  fontFamily?: string;
  fontSize?: number;
  fontWeight?: 'regular' | 'medium' | 'semibold' | 'bold';
  lineHeight?: number;
  letterSpacing?: number;
  textTransform?: 'none' | 'uppercase';
  textDecoration?: 'none' | 'underline' | 'lineThrough';
};

export type Span = {
  text: string;
  bold?: boolean;
  italic?: boolean;
  textColor?: string;
  actions?: Action[];
};

/** The words an "Other" option asks for (correction 16). */
export type OtherText = { questionId: string; placeholder?: string; maxLength: number };

/** The value of an option of a choicePicker (clause 6.8). */
export type OptionValue = string | number;

/** A component that asks a question, and stores its answer (clause 10.1). */
export type Question = Extract<
  Component,
  { type: 'choicePicker' | 'textField' | 'checkbox' }
>;

type QuestionBase = {
  questionId: string;
  /** What its entry is kept under: its own, even when tabs share a `questionId`. */
  key: string;
  /** The accessible name; drawn beside a checkbox, and above others with `showLabel`. */
  label: string;
  /** Draws `label` above the control, marked when required. */
  showLabel: boolean;
  required: boolean;
  requiredMessage?: string;
} & TextStyle;

export type Component = { id?: string } & (
  | ({
      type: 'row' | 'column';
      children: Component[];
      /** A row only: its children keep their widths and scroll sideways (6.16). */
      scrollable?: boolean;
      gap?: number;
      align?: string;
      justify?: string;
      width?: Size;
      height?: Size;
      actions?: Action[];
      label?: string;
      backgroundGradient?: Gradient;
    } & Box)
  | ({
      type: 'stack';
      children: Component[];
      align?: string;
      backgroundGradient?: Gradient;
    } & Box)
  | ({
      type: 'text';
      text?: string;
      spans?: Span[];
      variant?: string;
      align?: string;
      maxLines?: number;
    } & TextStyle)
  | ({
      type: 'image';
      src: string;
      darkSrc?: string;
      /** Draws its visible pixels in this colour, as an icon (format 6.21). */
      tintColor?: string;
      width: number;
      height: number;
      displayWidth?: Size;
      displayHeight?: number;
      fit?: string;
      align?: 'start' | 'center' | 'end';
      borderColor?: string;
      borderRadius?: number;
      alt?: string;
      decorative?: true;
      actions?: Action[];
    } & Effects)
  | {
      type: 'divider';
      color?: string;
      thickness?: number;
      width?: Size;
      align?: 'start' | 'center' | 'end';
    }
  | ({ type: 'list'; style: 'bulleted' | 'numbered'; items: string[] } & TextStyle)
  | { type: 'spacer'; height: number }
  | {
      /** A bar filled to `value` out of `max` (correction 20). */
      type: 'progress';
      value: number;
      max: number;
      label: string;
      color?: string;
      trackColor?: string;
      fullColor?: string;
      height: number;
    }
  | {
      /** Panels behind a switch (correction 20). */
      type: 'tabs';
      /**
       * What the tab showing is kept under, with the answers, so it stays when the message
       * comes back. No question's id holds a `#`.
       */
      key: string;
      tabs: { label: string; children: Component[] }[];
    }
  | ({
      type: 'countdown';
      /** When it reaches zero, in milliseconds since 1970 (clause 6.13). */
      endsAt: number;
      units: CountdownUnit[];
      labels: Record<CountdownUnit, string>;
      atZero: 'hide' | 'dismiss';
      align: 'start' | 'center' | 'end';
    } & TextStyle)
  | ({
      type: 'button';
      text: string;
      actions: Action[];
      variant?: string;
      borderRadius?: number;
      width?: Size;
      /** Each overrides what the variant draws from the theme (clause 6.7). */
      backgroundColor?: string;
      borderColor?: string;
      padding?: number | number[];
    } & TextStyle &
      Effects)
  | (QuestionBase & {
      type: 'choicePicker';
      /**
       * `text`: choosing it asks for words too, answered under their own id. `detail`:
       * drawn at the option's end, such as a price (correction 20).
       */
      options: { value: OptionValue; label: string; detail?: string; text?: OtherText }[];
      displayStyle: 'list' | 'chips' | 'stars' | 'scale' | 'dropdown' | 'emoji';
      placeholder?: string;
      multiple: boolean;
      /** A new order at each display (clause 6.8); never for stars or a scale. */
      shuffleOptions: boolean;
      minSelections: number;
      maxSelections: number;
      invalidMessage?: string;
      /** Under a scale's first and last cells, such as "Not likely" and "Very likely". */
      minLabel?: string;
      maxLabel?: string;
      /** A single choice that answers the step at once, as its `submit` would. */
      submitOnChoose: boolean;
    })
  | (QuestionBase & {
      type: 'textField';
      inputType: 'text' | 'email' | 'phone' | 'number';
      placeholder?: string;
      lines: number;
      maxLength: number;
      minValue?: number;
      maxValue?: number;
      decimalPlaces: number;
      invalidMessage?: string;
      /** What the browser may fill it with. */
      autocomplete?: 'email' | 'given-name' | 'family-name' | 'tel';
      /** The fewest characters a text answer takes. */
      minLength?: number;
      /**
       * A phone number's country, chosen from these, in their order: ISO 3166-1 alpha-2,
       * such as GB, and its dialling code, such as 44. Kirora sends the list.
       */
      countries?: [string, string][];
      /** Where the list starts: one of `countries`. */
      defaultCountry?: string;
    })
  | (QuestionBase & {
      type: 'checkbox';
      /** Its words with links, drawn in place of `label`, which stays the plain words. */
      spans?: Span[];
    })
  | {
      type: 'html';
      id: string;
      /** A complete HTML document, run only in the sandbox (clause 17.4). */
      html: string;
      title: string;
      /** In layout units; without it, the document's own height. */
      height?: number;
    }
  | {
      type: 'video';
      id: string;
      /** Where it plays: an MP4 file here, or the service's own player (clause 6.11). */
      source:
        | { kind: 'file'; url: string }
        | { kind: 'youtube' | 'vimeo'; videoId: string; hash?: string };
      poster: string;
      label: string;
      width: number;
      height: number;
      displayWidth?: Size;
      borderRadius?: number;
      autoplay: boolean;
      loop: boolean;
    }
);

export type Delivery = {
  format: string;
  /** This copy for this customer (the format's `deliveryId`, renamed by Kirora). */
  messageId: string;
  /** Every copy of one sending (the format's `messageId`, renamed by Kirora). */
  dispatchId: string;
  revision: number;
  priority: number;
  /** Epoch ms. */
  expiresAt: number;
  language: string;
  direction: 'ltr' | 'rtl';
  display: {
    mode: 'modal' | 'fullscreen' | 'banner' | 'inline' | 'tooltip';
    /** A modal's, a banner's or a tooltip's (clause 5.2). */
    position:
      | 'top'
      | 'center'
      | 'bottom'
      | 'topStart'
      | 'topEnd'
      | 'bottomStart'
      | 'bottomEnd'
      | 'auto'
      | 'start'
      | 'end';
    /** inline: the element marked `data-kirora-placement` with this id. */
    placementId?: string;
    /** inline: has a close control (clause 5.4). */
    dismissible: boolean;
    /** tooltip: the element marked `data-kirora-element` with this id. */
    elementId?: string;
    /** tooltip: dims the page around the element, with a rounded cut-out (correction 17). */
    spotlight?: { padding: number; borderRadius: number; overlay: string };
    dismissOnOutsideTap: boolean;
    /** modal: its widest, in px (clause 5.3); 400 when absent. */
    maxWidth?: number;
    /** modal: the cover behind it, as CSS (clause 5.3); black at 50% when absent. */
    overlay?: string;
    /** Closes by itself after this long on screen, in ms (clause 5.2). */
    autoDismiss?: number;
    /** Ready once the page rules have matched this long, in ms (clause 4.5). */
    delay?: number;
    /** Ready once the customer has scrolled this far down the page, in percent. */
    scrollPercent?: number;
    /** Ready when the pointer leaves the page through its top edge. */
    exitIntent: boolean;
  };
  /** Ready only after the site records this event (clause 4.5). */
  trigger?: { event: string; where: PropertyRule[] };
  /** Shown only where push permission hasn't been asked yet (clause 4.6). */
  pushPrimer: boolean;
  /** Keys and words for the site's own code, given to its listeners (clause 4.7). */
  extras?: Record<string, string>;
  /** Entry and step transitions (clause 12.1). */
  animation: {
    enter: 'none' | 'fade' | 'slide' | 'scale';
    /** As it goes: `enter`'s when absent (correction 16). */
    exit: 'none' | 'fade' | 'slide' | 'scale';
    step: 'none' | 'fade' | 'slide';
  };
  theme: Theme;
  /** How far through its steps the customer is shown to be: as dots, or "2 of 3". */
  progress: 'none' | 'dots' | 'text';
  /**
   * `next`: the step `submit` goes to; the following one when absent. `target`: a tour's
   * step, beside its own element. `pageRules`: the pages it shows on (correction 17).
   */
  steps: Step[];
  pageRules?: { include?: PageRule[]; exclude?: PageRule[]; domains?: string[] };
};

export type Step = {
  id: string;
  root: Component;
  next?: string;
  target?: { elementId: string; position?: 'auto' | 'top' | 'bottom' | 'start' | 'end' };
  pageRules?: { include: PageRule[] };
  /** Closes the message this long (ms) after the step shows, in place of the display's. */
  autoDismiss?: number;
};

/** `regex`: `value` is a JavaScript pattern; otherwise `*` stands for any text. */
type PageRule = {
  platform: string;
  value: string;
  regex?: RegExp;
  /** Whether `regex` can be tried on an address: on some, it could hold up the page. */
  triable?: (address: string) => boolean;
};

/** A rule about one property of an event (clause 4.5). */
type PropertyRule = {
  property: string;
  operator: 'equals' | 'lte' | 'gte';
  value: string | number | boolean;
};

/** What receiving a delivery comes to (clause 14.2). */
export type DeliveryCheck =
  | { kind: 'ok'; delivery: Delivery }
  | { kind: 'invalid' }
  | { kind: 'unsupported'; feature: string };

/** Limits an SDK must reject a delivery for (clause 18). */
const MAX_BYTES = 100 * 1024;
const MAX_STEPS = 10;
const MAX_COMPONENTS = 100;
const MAX_DEPTH = 8;
const MAX_IMAGES = 10;

export const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
/** How long a message or a step may wait before it closes by itself (5.2). */
const MIN_AUTO_DISMISS_MS = 3_000;
const MAX_AUTO_DISMISS_MS = 10 * 60_000;

const COLOR_PATTERN = /^#[0-9A-Fa-f]{6}([0-9A-Fa-f]{2})?$/;
// A lowercase letter, then letters or digits, as in buttonText (clause 2.3).
const NAME_PATTERN = /^[a-z][A-Za-z0-9]{0,31}$/;

/** Thrown inside the check: the delivery is invalid, or uses `feature`. */
class RejectedDelivery extends Error {
  constructor(readonly feature?: string) {
    super(feature);
  }
}

const invalid = (): never => {
  throw new RejectedDelivery();
};
const unsupported = (feature: string): never => {
  throw new RejectedDelivery(feature);
};

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function object(value: unknown): Json {
  return isObject(value) ? value : invalid();
}
function string(value: unknown, max = Infinity, min = 0): string {
  return typeof value === 'string' && value.length >= min && value.length <= max
    ? value
    : invalid();
}
function optionalString(value: unknown, max?: number): string | undefined {
  return value === undefined ? undefined : string(value, max);
}
function integer(value: unknown, min: number, max = Infinity): number {
  return Number.isInteger(value) && (value as number) >= min && (value as number) <= max
    ? (value as number)
    : invalid();
}
function optionalInteger(value: unknown, min: number, max: number): number | undefined {
  return value === undefined ? undefined : integer(value, min, max);
}
function id(value: unknown): string {
  return typeof value === 'string' && ID_PATTERN.test(value) ? value : invalid();
}
function colorName(value: unknown): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  return typeof value === 'string' && NAME_PATTERN.test(value) ? value : invalid();
}
/** Up to 20 keys, each word at most 1,000 characters (clause 4.7). */
function extrasOf(value: unknown): Record<string, string> | undefined {
  if (value === undefined) {
    return undefined;
  }
  const entries = Object.entries(object(value));
  if (entries.length > 20) {
    invalid();
  }
  return Object.fromEntries(
    entries.map(([key, word]) => [string(key, 64, 1), string(word, 1000)]),
  );
}

/** A tooltip's spotlight: its gap round the element, its corners, and the cover. */
function spotlight(json: Json): NonNullable<Delivery['display']['spotlight']> {
  return {
    padding: optionalInteger(json.padding, 0, 24) ?? 8,
    borderRadius: optionalInteger(json.borderRadius, 0, 24) ?? 8,
    overlay: overlay(json.overlayColor, json.overlayOpacity) ?? 'rgba(0,0,0,.5)',
  };
}

/** A modal's cover from its colour and opacity, either defaulting to black at 0.5. */
function overlay(color: unknown, opacity: unknown): string | undefined {
  if (color === undefined && opacity === undefined) {
    return undefined;
  }
  const hex = color === undefined ? '#000000' : string(color);
  if (!COLOR_PATTERN.test(hex)) {
    invalid();
  }
  const alpha =
    opacity === undefined
      ? 0.5
      : typeof opacity === 'number' && opacity >= 0 && opacity <= 1
        ? opacity
        : invalid();
  const channel = (start: number) => parseInt(hex.slice(start, start + 2), 16);
  return `rgba(${channel(1)},${channel(3)},${channel(5)},${alpha})`;
}
/** A theme colour's name, or an exact `#RRGGBB` (clause 8.1). */
function colorValue(value: unknown): string | undefined {
  if (typeof value === 'string' && COLOR_PATTERN.test(value)) {
    return value;
  }
  return colorName(value);
}
/** Each field given, or left out for the theme's (clauses 6.4, 6.7, 6.8). */
function textStyle(json: Json, maxFontSize: number): TextStyle {
  return {
    textColor: colorValue(json.textColor),
    fontFamily: optionalString(json.fontFamily, 100),
    fontSize: optionalInteger(json.fontSize, 12, maxFontSize),
    fontWeight:
      json.fontWeight === undefined
        ? undefined
        : choice(
            json.fontWeight,
            ['regular', 'medium', 'semibold', 'bold'] as const,
            'regular',
          ),
    lineHeight: optionalNumber(json.lineHeight, 1, 3),
    letterSpacing: optionalInteger(json.letterSpacing, -2, 20),
    textTransform:
      json.textTransform === undefined
        ? undefined
        : choice(json.textTransform, ['none', 'uppercase'] as const, 'none'),
    textDecoration:
      json.textDecoration === undefined
        ? undefined
        : choice(
            json.textDecoration,
            ['none', 'underline', 'lineThrough'] as const,
            'none',
          ),
  };
}
/** A box's border, shadow and opacity (clause 6.2). */
function effects(json: Json): Effects {
  return {
    borderWidth: optionalInteger(json.borderWidth, 0, 8),
    borderStyle:
      json.borderStyle === undefined
        ? undefined
        : choice(json.borderStyle, ['solid', 'dashed'] as const, 'solid'),
    shadow:
      json.shadow === undefined
        ? undefined
        : choice(json.shadow, ['none', 'small', 'medium', 'large'] as const, 'none'),
    opacity: optionalNumber(json.opacity, 0, 1),
  };
}
/** The autofill this SDK knows, and the kind of answer each suits (WCAG 1.3.5). */
const AUTOCOMPLETE = {
  email: 'email',
  tel: 'phone',
  'given-name': 'text',
  'family-name': 'text',
} as const;

function optionalNumber(value: unknown, min: number, max: number): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  return typeof value === 'number' && value >= min && value <= max ? value : invalid();
}
function array(value: unknown, min: number, max: number): unknown[] {
  return Array.isArray(value) && value.length >= min && value.length <= max
    ? value
    : invalid();
}
/** How a message comes in and goes. */
const MOTIONS = ['none', 'fade', 'slide', 'scale'] as const;

/** An enumerated value with a default: an unknown one is the default (clause 13.3). */
function choice<Value extends string>(
  value: unknown,
  values: readonly Value[],
  fallback: Value,
): Value {
  if (value === undefined) {
    return fallback;
  }
  string(value);
  return values.includes(value as Value) ? (value as Value) : fallback;
}
function size(value: unknown): Size | undefined {
  if (value === undefined || value === 'fit' || value === 'fill') {
    return value;
  }
  return integer(value, 1, 1000);
}
function https(value: unknown): string {
  const url = string(value, 2048);
  // No whitespace: in a srcset it would start a second address, perhaps on the site's
  // own origin. A real address never has any.
  return isHttps(url) && !/\s/.test(url) ? url : invalid();
}

/**
 * A component's type, or one of its actions or conditions, this SDK doesn't know: its
 * fallback is used instead.
 */
class UnknownFeature extends Error {
  constructor(readonly feature: string) {
    super(feature);
  }
}

const unknownFeature = (feature: string): never => {
  throw new UnknownFeature(feature);
};

/** `url` is an https address: the only kind a message may load or open. */
const isHttps = (url: string): boolean => /^https:\/\//i.test(url);

const COUNTDOWN_END_ACTIONS = ['hide', 'dismiss'] as const;
const BANNER_POSITIONS = [
  'top',
  'bottom',
  'topStart',
  'topEnd',
  'bottomStart',
  'bottomEnd',
] as const;

/** What the site allows a delivery to use. */
export type AllowedFeatures = {
  /** The `allowCustomHtml` option. */
  html: boolean;
  /** Push is set up, so a message may ask for its permission (clause 9.7). */
  push: boolean;
};

/**
 * Checks a delivery as received (clause 14.2): parsed, within the limits, its format and
 * display mode drawable here, and every required property present.
 */
export function checkDelivery(
  raw: unknown,
  allowed: AllowedFeatures = { html: false, push: false },
): DeliveryCheck {
  try {
    if (typeof raw === 'string') {
      if (utf8Length(raw) > MAX_BYTES) {
        return { kind: 'invalid' };
      }
      raw = JSON.parse(raw);
    }
    return { kind: 'ok', delivery: delivery(object(raw), allowed) };
  } catch (error) {
    if (error instanceof RejectedDelivery) {
      return error.feature === undefined
        ? { kind: 'invalid' }
        : { kind: 'unsupported', feature: error.feature };
    }
    // Not JSON.
    return { kind: 'invalid' };
  }
}

/** Components and images so far, within the limits; and whether custom HTML may run. */
type ReadContext = {
  components: number;
  images: number;
  allowed: AllowedFeatures;
  /** Steps that actions go to: each must be one of the delivery's (clause 19.3). */
  stepIds: string[];
  /** Where each question so far is asked. */
  questions: Map<string, QuestionUse[]>;
  /** The tabs the component being read is in, outermost first. */
  tabs: { key: string; index: number }[];
  /** Questions whose answer a link or the site's own action is given. */
  passed: string[];
};

/** One place a question is asked: the tabs it's in, and its choices if it has any. */
type QuestionUse = { tabs: ReadContext['tabs']; picker?: Picker };
type Picker = { values: OptionValue[]; multiple: boolean };

function delivery(json: Json, allowed: AllowedFeatures): Delivery {
  const format = string(json.format);
  const major = /^(\d+)\.\d+$/.exec(format)?.[1] ?? invalid();
  if (major !== FORMAT.split('.')[0]) {
    unsupported('format');
  }
  const expiresAt = Date.parse(string(json.expiresAt));
  if (Number.isNaN(expiresAt)) {
    invalid();
  }
  const display = object(json.display);
  const mode = string(display.mode);
  if (!['modal', 'fullscreen', 'banner', 'inline', 'tooltip'].includes(mode)) {
    unsupported(mode);
  }
  const shownMode = mode as Delivery['display']['mode'];
  const delay =
    display.delay === undefined ? undefined : duration(display.delay, 0, 60 * 60_000);
  const scrollPercent = optionalInteger(display.scrollPercent, 1, 100);
  const exitIntent = display.exitIntent === true;
  const trigger = json.trigger === undefined ? undefined : eventTrigger(json.trigger);
  // One way of timing, and with a trigger only a delay (clause 4.5).
  if (
    [delay, scrollPercent, exitIntent || undefined].filter((set) => set !== undefined)
      .length > 1 ||
    (trigger && (scrollPercent !== undefined || exitIntent))
  ) {
    invalid();
  }
  // A touch screen gives no sign that the customer is about to leave.
  if (exitIntent && !matchMedia('(hover: hover) and (pointer: fine)').matches) {
    unsupported('exitIntent');
  }
  const position =
    mode === 'banner'
      ? // One from a later minor version: where to show can't be told (clause 13.3).
        (BANNER_POSITIONS.find((known) => known === display.position) ??
        unsupported(string(display.position)))
      : mode === 'tooltip'
        ? choice(display.position, ['auto', 'top', 'bottom', 'start', 'end'], 'auto')
        : choice(display.position, ['top', 'center', 'bottom'], 'center');

  const context = newCounts(allowed);
  const steps = array(json.steps, 1, MAX_STEPS).map((step): Step => {
    const {
      id: stepId,
      root,
      next,
      target,
      pageRules: pages,
      autoDismiss,
    } = object(step);
    const asked = context.questions.size;
    const drawn = resolve(root, 1, context);
    // Only a modal or a banner closes by itself, and never on a question (correction 25).
    const closesAfter =
      autoDismiss === undefined || (mode !== 'modal' && mode !== 'banner')
        ? undefined
        : duration(autoDismiss, MIN_AUTO_DISMISS_MS, MAX_AUTO_DISMISS_MS);
    if (closesAfter && context.questions.size > asked) {
      invalid();
    }
    checkSubmits(drawn);
    const to = next === undefined ? undefined : id(next);
    if (to) {
      context.stepIds.push(to);
    }
    const aim = target === undefined ? undefined : object(target);
    // Only a tooltip points at an element; and a step's pages only include.
    if (
      (aim && mode !== 'tooltip') ||
      (pages !== undefined && 'exclude' in object(pages))
    ) {
      invalid();
    }
    const include = pages === undefined ? undefined : pageRules(pages)?.include;
    return {
      id: id(stepId),
      root: drawn,
      next: to,
      target: aim && {
        elementId: id(aim.elementId),
        position:
          aim.position === undefined
            ? undefined
            : choice(
                aim.position,
                ['auto', 'top', 'bottom', 'start', 'end'] as const,
                'auto',
              ),
      },
      pageRules:
        pages === undefined
          ? undefined
          : { include: include?.length ? include : invalid() },
      autoDismiss: closesAfter,
    };
  });
  const ids = steps.map(({ id }) => id);
  if (
    new Set(ids).size !== ids.length ||
    context.stepIds.some((stepId) => !ids.includes(stepId)) ||
    // Only one chosen option is passed on: never what a customer typed. A question that
    // isn't in the message just adds nothing (correction 25).
    context.passed.some((questionId) =>
      context.questions.get(questionId)?.some(({ picker }) => !picker || picker.multiple),
    )
  ) {
    invalid();
  }
  const animation = json.animation === undefined ? {} : object(json.animation);
  const enter = choice(animation.enter, MOTIONS, 'fade');

  return {
    format,
    messageId: id(json.messageId),
    dispatchId: id(json.dispatchId),
    revision: integer(json.revision, 1),
    priority: integer(json.priority, 0),
    expiresAt,
    language: string(json.language, 35, 2),
    direction: choice(json.direction, ['ltr', 'rtl'], 'ltr'),
    display: {
      mode: shownMode,
      position,
      placementId: mode === 'inline' ? id(display.placementId) : undefined,
      dismissible: mode === 'inline' && display.dismissible === true,
      elementId: mode === 'tooltip' ? id(display.elementId) : undefined,
      dismissOnOutsideTap: mode === 'modal' && display.dismissOnOutsideTap === true,
      maxWidth:
        mode === 'modal' ? optionalInteger(display.maxWidth, 280, 960) : undefined,
      overlay:
        mode === 'modal'
          ? overlay(display.overlayColor, display.overlayOpacity)
          : undefined,
      spotlight:
        mode === 'tooltip' && display.spotlight !== undefined
          ? spotlight(object(display.spotlight))
          : undefined,
      // Not for fullscreen (clause 5.2).
      autoDismiss:
        display.autoDismiss === undefined || mode === 'fullscreen'
          ? undefined
          : duration(display.autoDismiss, MIN_AUTO_DISMISS_MS, MAX_AUTO_DISMISS_MS),
      delay,
      scrollPercent,
      exitIntent,
    },
    trigger,
    pushPrimer: json.pushPrimer === true,
    extras: extrasOf(json.extras),
    animation: {
      enter,
      exit: choice(animation.exit, MOTIONS, enter),
      step: choice(animation.step, ['none', 'fade', 'slide'], 'none'),
    },
    theme: theme(object(json.theme)),
    progress: choice(json.progress, ['none', 'dots', 'text'], 'none'),
    steps,
    pageRules: pageRules(json.pageRules),
  };
}

function theme(json: Json): Theme {
  const colors: Record<string, ColorPair> = {};
  for (const [name, pair] of Object.entries(object(json.colors))) {
    const { light, dark } = object(pair);
    if (
      !NAME_PATTERN.test(name) ||
      !COLOR_PATTERN.test(string(light)) ||
      !COLOR_PATTERN.test(string(dark))
    ) {
      invalid();
    }
    colors[name] = { light: light as string, dark: dark as string };
  }
  for (const required of ['background', 'text', 'accent', 'buttonText']) {
    if (!colors[required]) {
      invalid();
    }
  }
  colors.error ??= { light: '#B42318', dark: '#FDA29B' };
  return {
    colors,
    fontFamily: optionalString(json.fontFamily, 100),
    baseFontSize: optionalInteger(json.baseFontSize, 14, 18) ?? 16,
    borderRadius: optionalInteger(json.borderRadius, 0, 64) ?? 8,
  };
}

function pageRules(value: unknown): Delivery['pageRules'] {
  if (value === undefined) {
    return undefined;
  }
  const json = object(value);
  const rules = (list: unknown) =>
    list === undefined
      ? undefined
      : array(list, 0, 20).map((item): PageRule => {
          const rule = object(item);
          const platform = string(rule.platform);
          if (platform !== 'web' && platform !== 'any') {
            // Matches no page here, whatever it holds. Kept, as a message only for
            // another platform's pages shows on none of these.
            return { platform, value: '' };
          }
          const pattern = string(rule.value, 500, 1);
          const match = rule.match === undefined ? 'wildcard' : string(rule.match);
          if (match === 'wildcard') {
            return { platform, value: pattern };
          }
          if (match !== 'regex') {
            // From a later minor version: where to show can't be told (clause 13.3).
            unsupported(match);
          }
          try {
            return {
              platform,
              value: pattern,
              regex: new RegExp(pattern),
              triable: patternGuard(pattern),
            };
          } catch {
            return invalid();
          }
        });
  return {
    include: rules(json.include),
    exclude: rules(json.exclude),
    domains:
      json.domains === undefined
        ? undefined
        : array(json.domains, 1, 20).map((domain) => {
            // A host name, or `*.` and a domain; never an address with a scheme or path.
            const name = string(domain, 253, 1).toLowerCase();
            return /^(\*\.)?[a-z\d-]+(\.[a-z\d-]+)*$/.test(name) ? name : invalid();
          }),
  };
}

/**
 * A component, with every type this SDK can't draw replaced by its fallback, which may
 * have one of its own. Rejects the delivery if one has none (clause 13.3).
 */
function resolve(value: unknown, depth: number, context: ReadContext): Component {
  const json = object(value);
  try {
    return component(json, depth, context);
  } catch (error) {
    if (!(error instanceof UnknownFeature)) {
      throw error;
    }
    if (json.fallback === undefined) {
      return unsupported(error.feature);
    }
    return resolve(json.fallback, depth, context);
  }
}

function component(json: Json, depth: number, context: ReadContext): Component {
  if (depth > MAX_DEPTH || ++context.components > MAX_COMPONENTS) {
    invalid();
  }
  const type = string(json.type);
  const componentId = json.id === undefined ? undefined : id(json.id);
  const children = (max: number, min = 0) =>
    array(json.children, min, max).map((child) => resolve(child, depth + 1, context));
  const box = {
    padding: padding(json.padding),
    // Only rows, columns and stacks take the whole box.
    backgroundGradient: gradient(json.backgroundGradient),
    backgroundColor: colorValue(json.backgroundColor),
    borderColor: colorValue(json.borderColor),
    // Up to 999, which draws a circle or a pill (format 6.23); a theme's stops at 64.
    borderRadius: optionalInteger(json.borderRadius, 0, 999),
    ...effects(json),
  };
  // Actions need an id on their component (clause 6.1).
  const withActions = (value: unknown = json.actions) => {
    const list = actions(value, context);
    if (list && componentId === undefined) {
      invalid();
    }
    return list;
  };

  const spansOf = () =>
    json.spans === undefined
      ? undefined
      : array(json.spans, 1, 20).map((value): Span => {
          const span = object(value);
          const list = withActions(span.actions);
          return {
            text: string(span.text, 1000, 1),
            bold: span.bold === true,
            italic: span.italic === true,
            textColor: colorValue(span.textColor),
            actions: list,
          };
        });

  switch (type) {
    case 'row':
    case 'column': {
      const list = withActions();
      // Only a row scrolls.
      if (
        json.scrollable !== undefined &&
        (type === 'column' || typeof json.scrollable !== 'boolean')
      ) {
        invalid();
      }
      return {
        type,
        id: componentId,
        children: children(30),
        scrollable: json.scrollable === true || undefined,
        gap: optionalInteger(json.gap, 0, 64),
        align: choice(json.align, ['start', 'center', 'end', 'stretch'], 'stretch'),
        justify: choice(
          json.justify,
          ['start', 'center', 'end', 'spaceBetween'],
          'start',
        ),
        width: size(json.width),
        height: size(json.height),
        actions: list,
        // REQUIRED with actions.
        label: list ? string(json.label, 200, 1) : optionalString(json.label, 200),
        ...box,
      };
    }
    case 'stack':
      return {
        type,
        id: componentId,
        children: children(5, 1),
        align: choice(
          json.align,
          [
            'topStart',
            'top',
            'topEnd',
            'start',
            'center',
            'end',
            'bottomStart',
            'bottom',
            'bottomEnd',
          ],
          'topStart',
        ),
        ...box,
      };
    case 'text': {
      const spans = spansOf();
      const text = optionalString(json.text, 2000);
      // Exactly one of text and spans.
      if ((text === undefined) === (spans === undefined)) {
        invalid();
      }
      return {
        type,
        id: componentId,
        text,
        spans,
        variant: choice(json.variant, ['title', 'heading', 'body', 'caption'], 'body'),
        ...textStyle(json, 72),
        align: choice(json.align, ['start', 'center', 'end'] as const, 'start'),
        maxLines: optionalInteger(json.maxLines, 1, 20),
      };
    }
    case 'image': {
      if (++context.images > MAX_IMAGES) {
        invalid();
      }
      const alt = optionalString(json.alt, 250);
      const decorative = json.decorative === true ? true : undefined;
      // Exactly one of alt and decorative, and a decorative image has no actions.
      if ((alt === undefined) === (decorative === undefined)) {
        invalid();
      }
      const list = withActions();
      if (decorative && list) {
        invalid();
      }
      return {
        type,
        id: componentId,
        src: https(json.src),
        darkSrc: json.darkSrc === undefined ? undefined : https(json.darkSrc),
        width: integer(json.width, 1, 4096),
        height: integer(json.height, 1, 4096),
        displayWidth: size(json.displayWidth),
        displayHeight: optionalInteger(json.displayHeight, 1, 1000),
        fit: choice(json.fit, ['cover', 'contain'], 'cover'),
        align:
          json.align === undefined
            ? undefined
            : choice(json.align, ['start', 'center', 'end'] as const, 'start'),
        ...box,
        alt,
        decorative,
        actions: list,
        tintColor: colorValue(json.tintColor),
      };
    }
    case 'divider':
      return {
        type,
        id: componentId,
        color: colorValue(json.color),
        thickness: optionalInteger(json.thickness, 1, 8),
        width: size(json.width),
        align:
          json.align === undefined
            ? undefined
            : choice(json.align, ['start', 'center', 'end'] as const, 'start'),
      };
    case 'list':
      return {
        type,
        id: componentId,
        style: choice(json.style, ['bulleted', 'numbered'], 'bulleted'),
        items: array(json.items, 1, 50).map((item) => string(item, 500, 1)),
        ...textStyle(json, 72),
      };
    case 'spacer':
      return { type, id: componentId, height: integer(json.height, 1, 200) };
    case 'progress': {
      const value = optionalNumber(json.value, 0, Infinity);
      const max = optionalNumber(json.max, Number.MIN_VALUE, Infinity);
      return {
        type,
        id: componentId,
        value: value ?? invalid(),
        max: max ?? invalid(),
        label: string(json.label, 200, 1),
        color: colorValue(json.color),
        trackColor: colorValue(json.trackColor),
        fullColor: colorValue(json.fullColor),
        height: optionalInteger(json.height, 4, 24) ?? 8,
      };
    }
    case 'tabs': {
      const key = `#tabs:${context.components}`;
      return {
        type,
        id: componentId,
        key,
        tabs: array(json.tabs, 2, 4).map((value, index) => {
          const tab = object(value);
          context.tabs.push({ key, index });
          const children = array(tab.children, 1, 30).map((child) =>
            resolve(child, depth + 1, context),
          );
          context.tabs.pop();
          return { label: string(tab.label, 40, 1), children };
        }),
      };
    }
    case 'countdown': {
      const endsAt = Date.parse(string(json.endsAt, 40, 1));
      const labels = object(json.labels);
      const units =
        json.units === undefined
          ? [...COUNTDOWN_UNITS]
          : array(json.units, 1, 4).map((unit) =>
              choice(unit, COUNTDOWN_UNITS, 'seconds'),
            );
      if (Number.isNaN(endsAt)) {
        invalid();
      }
      return {
        type,
        id: componentId,
        endsAt,
        // Largest first, each once, whatever order they came in.
        units: COUNTDOWN_UNITS.filter((unit) => units.includes(unit)),
        labels: {
          days: string(labels.days, 30, 1),
          hours: string(labels.hours, 30, 1),
          minutes: string(labels.minutes, 30, 1),
          seconds: string(labels.seconds, 30, 1),
        },
        atZero:
          json.atZero === undefined
            ? 'hide'
            : (COUNTDOWN_END_ACTIONS.find((known) => known === json.atZero) ??
              unknownFeature(string(json.atZero))),
        align: choice(json.align, ['start', 'center', 'end'] as const, 'start'),
        ...textStyle(json, 72),
      };
    }
    case 'video': {
      const source = videoSource(https(json.src));
      const autoplay = json.autoplay === true;
      const loop = json.loop === true;
      if (componentId === undefined || (source.kind !== 'file' && (autoplay || loop))) {
        invalid();
      }
      return {
        type,
        id: componentId!,
        source,
        poster: https(json.poster),
        label: string(json.label, 250, 1),
        width: integer(json.width, 1, 4096),
        height: integer(json.height, 1, 4096),
        displayWidth: size(json.displayWidth),
        borderRadius: box.borderRadius,
        autoplay,
        loop,
      };
    }
    case 'button': {
      const list = withActions() ?? invalid();
      return {
        type,
        id: componentId,
        text: string(json.text, 60, 1),
        actions: list,
        variant: choice(json.variant, ['primary', 'secondary', 'link'], 'primary'),
        width: size(json.width),
        ...textStyle(json, 32),
        ...box,
      };
    }
    case 'choicePicker': {
      const displayStyle = choice(
        json.displayStyle,
        ['list', 'chips', 'stars', 'scale', 'dropdown', 'emoji'],
        'list',
      );
      // Options in a fixed order: never shuffled, and no "Other".
      const ordered = ['stars', 'scale', 'emoji'].includes(displayStyle);
      const options = array(json.options, 2, displayStyle === 'dropdown' ? 250 : 20).map(
        (item) => {
          const option = object(item);
          const { value } = option;
          // Kirora takes a chosen value of up to 100 characters.
          if (typeof value === 'string' ? value.length > 100 : !Number.isInteger(value)) {
            invalid();
          }
          const other = option.text === undefined ? undefined : object(option.text);
          return {
            value: value as OptionValue,
            label: string(option.label, 100, 1),
            detail:
              option.detail === undefined ? undefined : string(option.detail, 60, 1),
            text: other && {
              questionId: id(other.questionId),
              placeholder: optionalString(other.placeholder, 100),
              maxLength: optionalInteger(other.maxLength, 1, 1000) ?? 1000,
            },
          };
        },
      );
      // At most one "Other", never among faces, stars or numbers, its words' id unused by
      // any question.
      const others = options.flatMap(({ text }) => (text ? [text.questionId] : []));
      if (others.length > 1 || (others.length && ordered)) {
        invalid();
      }
      for (const questionId of others) {
        keyOf(questionId, context);
      }
      const values = options.map(({ value }) => value);
      const multiple = json.multiple === true;
      const minSelections = optionalInteger(json.minSelections, 1, 20);
      const maxSelections = optionalInteger(json.maxSelections, 1, 20);
      const limits = minSelections !== undefined || maxSelections !== undefined;
      const atMost = maxSelections ?? options.length;
      if (
        new Set(values).size !== values.length ||
        (multiple && displayStyle !== 'list' && displayStyle !== 'chips') ||
        // Faces from unhappy to happy: 3 or 5 of them.
        (displayStyle === 'emoji' && options.length !== 3 && options.length !== 5) ||
        (limits && !multiple) ||
        (minSelections ?? 1) > atMost ||
        atMost > options.length ||
        ((displayStyle === 'stars' || displayStyle === 'scale') &&
          values.some(
            (value, index) =>
              typeof value !== 'number' ||
              (index > 0 && value <= (values[index - 1] as number)),
          ))
      ) {
        invalid();
      }
      return {
        type,
        ...questionBase(json, context, { values, multiple }),
        options,
        displayStyle,
        placeholder: optionalString(json.placeholder, 100),
        multiple,
        shuffleOptions: json.shuffleOptions === true && !ordered,
        minSelections: minSelections ?? 1,
        maxSelections: atMost,
        invalidMessage: optionalString(json.invalidMessage, 200),
        ...(displayStyle === 'scale' && {
          minLabel: optionalString(json.minLabel, 40),
          maxLabel: optionalString(json.maxLabel, 40),
        }),
        submitOnChoose: json.submitOnChoose === true && !multiple,
      };
    }
    case 'textField': {
      const inputType = choice(
        json.inputType,
        ['text', 'email', 'phone', 'number'],
        'text',
      );
      const isText = inputType === 'text';
      const isNumber = inputType === 'number';
      const limit = (value: unknown) =>
        value === undefined || typeof value === 'number' ? value : invalid();
      const minValue = limit(json.minValue);
      const maxValue = limit(json.maxValue);
      const lines = optionalInteger(json.lines, 1, 6) ?? 1;
      // Only for a phone number, with the countries Kirora lists.
      const countries =
        json.countryPicker === true
          ? array(json.countries, 1, 300).map((pair): [string, string] => {
              const [country, code] = Array.isArray(pair) ? (pair as unknown[]) : [];
              return typeof country === 'string' &&
                /^[A-Z]{2}$/.test(country) &&
                typeof code === 'string' &&
                /^\d{1,3}$/.test(code)
                ? [country, code]
                : invalid();
            })
          : undefined;
      const defaultCountry =
        json.defaultCountry === undefined ? undefined : string(json.defaultCountry, 2, 2);
      if (
        (countries && inputType !== 'phone') ||
        (defaultCountry !== undefined &&
          !countries?.some(([country]) => country === defaultCountry))
      ) {
        invalid();
      }
      // One this SDK doesn't know is left to the browser; a known one suits the answer.
      const autocomplete = Object.keys(AUTOCOMPLETE).find(
        (value): value is keyof typeof AUTOCOMPLETE => value === json.autocomplete,
      );
      if (autocomplete && AUTOCOMPLETE[autocomplete] !== inputType) {
        invalid();
      }
      if (
        (!isText && (lines > 1 || json.maxLength !== undefined)) ||
        (!isNumber &&
          (minValue !== undefined ||
            maxValue !== undefined ||
            json.decimalPlaces !== undefined)) ||
        (minValue ?? -Infinity) > (maxValue ?? Infinity)
      ) {
        invalid();
      }
      return {
        type,
        ...questionBase(json, context),
        inputType,
        placeholder: optionalString(json.placeholder, 100),
        lines,
        maxLength: optionalInteger(json.maxLength, 1, 1_000) ?? 500,
        minValue,
        maxValue,
        decimalPlaces: optionalInteger(json.decimalPlaces, 0, 4) ?? 0,
        invalidMessage: optionalString(json.invalidMessage, 200),
        autocomplete,
        minLength: isText ? optionalInteger(json.minLength, 1, 1_000) : undefined,
        countries,
        defaultCountry,
      };
    }
    case 'checkbox': {
      const spans = spansOf();
      // Links only, such as to a privacy policy: a tap there never ticks the box.
      if (spans?.some(({ actions }) => actions?.some(({ type }) => type !== 'openUrl'))) {
        invalid();
      }
      return { type, id: componentId, ...questionBase(json, context), spans };
    }
    case 'html':
      // Only where the site allows custom HTML; elsewhere the message isn't shown at all,
      // fallback or not.
      if (!context.allowed.html) {
        unsupported('html');
      }
      return {
        type,
        id: componentId ?? invalid(),
        html: string(json.html, 60_000, 1),
        title: string(json.title, 200, 1),
        height: optionalInteger(json.height, 1, 2_000),
      };
    default:
      throw new UnknownFeature(type);
  }
}

/**
 * Where a video plays: a YouTube or Vimeo address plays in that service's player, and any
 * other is an MP4 file (clause 6.11).
 */
function videoSource(url: string): Extract<Component, { type: 'video' }>['source'] {
  const { hostname, pathname, searchParams } = new URL(url);
  const host = hostname.replace(/^(www|m)\./, '');
  const youtube =
    host === 'youtu.be'
      ? pathname.slice(1)
      : host === 'youtube.com' || host === 'youtube-nocookie.com'
        ? (searchParams.get('v') ?? /^\/(?:embed|shorts)\/([^/]+)/.exec(pathname)?.[1])
        : undefined;
  if (youtube !== undefined) {
    return /^[\w-]{1,64}$/.test(youtube)
      ? { kind: 'youtube', videoId: youtube }
      : invalid();
  }
  if (host === 'vimeo.com' || host === 'player.vimeo.com') {
    // An unlisted video plays only with the hash in its address.
    const [, videoId, inPath] =
      /\/(\d{1,20})(?:\/(\w{1,64}))?(?:\/|$)/.exec(pathname) ?? [];
    const hash = inPath ?? /^\w{1,64}$/.exec(searchParams.get('h') ?? '')?.[0];
    return videoId ? { kind: 'vimeo', videoId, hash } : invalid();
  }
  return { kind: 'file', url };
}

/** A trigger: an event's name and up to five rules about its properties (4.5). */
function eventTrigger(value: unknown): NonNullable<Delivery['trigger']> {
  const json = object(value);
  const where =
    json.where === undefined
      ? []
      : array(json.where, 1, 5).map((item) => {
          const rule = object(item);
          const operator = string(rule.operator);
          const ruleValue = rule.value;
          if (!['equals', 'lte', 'gte'].includes(operator)) {
            // From a later minor version: when to show can't be told (clause 13.3).
            unsupported(operator);
          }
          if (
            !['string', 'number', 'boolean'].includes(typeof ruleValue) ||
            (operator !== 'equals' && typeof ruleValue !== 'number')
          ) {
            invalid();
          }
          return {
            property: string(rule.property, 100, 1),
            operator: operator as PropertyRule['operator'],
            value: ruleValue as PropertyRule['value'],
          };
        });
  return { event: string(json.event, 100, 1), where };
}

/** Whether an event's `properties` meet every rule of `where` (clause 4.5). */
export function eventMatches(
  where: PropertyRule[],
  properties: Record<string, unknown>,
): boolean {
  return where.every(({ property, operator, value }) => {
    const actual = properties[property];
    if (operator === 'equals') {
      return actual === value;
    }
    return (
      typeof actual === 'number' &&
      (operator === 'lte' ? actual <= (value as number) : actual >= (value as number))
    );
  });
}

/** Nothing counted yet, in a delivery that allows `allowed`. */
function newCounts(allowed: AllowedFeatures): ReadContext {
  return {
    components: 0,
    images: 0,
    allowed,
    stepIds: [],
    questions: new Map(),
    tabs: [],
    passed: [],
  };
}

/**
 * An action an html document asked for with `kirora.perform`, if it's one a document may
 * ask for and valid in `delivery` (clause 17.4).
 */
export function htmlAction(raw: unknown, delivery: Delivery): Action | undefined {
  const context = newCounts({ html: false, push: false });
  try {
    const [action] = actions([raw], context)!;
    const ids = delivery.steps.map(({ id }) => id);
    return ['openUrl', 'back', 'goToStep', 'track', 'dismiss'].includes(action!.type) &&
      context.stepIds.every((stepId) => ids.includes(stepId))
      ? action
      : undefined;
  } catch {
    return undefined;
  }
}

/** What every question has (clauses 6.8, 6.9 and 6.12). */
function questionBase(json: Json, context: ReadContext, picker?: Picker): QuestionBase {
  const questionId = id(json.questionId);
  return {
    questionId,
    key: keyOf(questionId, context, picker),
    label: string(json.label, 300, 1),
    showLabel: json.showLabel === true,
    required: json.required === true,
    requiredMessage: optionalString(json.requiredMessage, 200),
    ...textStyle(json, 32),
  };
}

/**
 * Counts a use of `questionId`, and gives the key its entry is kept under. An id is used
 * once, except by choices in different tabs of one block, each with values of its own:
 * one question, answered by the tab showing (correction 25).
 */
function keyOf(questionId: string, context: ReadContext, picker?: Picker): string {
  const uses = context.questions.get(questionId) ?? [];
  const tabs = [...context.tabs];
  for (const use of uses) {
    // Where the two part ways: in two tabs of the same block.
    const at = tabs.findIndex(
      ({ key, index }, depth) =>
        use.tabs[depth]?.key !== key || use.tabs[depth]?.index !== index,
    );
    if (
      !picker ||
      !use.picker ||
      at < 0 ||
      use.tabs[at]?.key !== tabs[at]!.key ||
      use.picker.values.some((value) => picker.values.includes(value))
    ) {
      invalid();
    }
  }
  context.questions.set(questionId, [...uses, { tabs, picker }]);
  // No question's id has a `#`.
  return uses.length ? `${questionId}#${uses.length}` : questionId;
}

type Tabs = Extract<Component, { type: 'tabs' }>;

/** The tab showing, from what's kept for it: the first until the customer changes it. */
export function shownTabIndex(component: Tabs, kept: unknown): number {
  const index = Array.isArray(kept) ? Number(kept[0]) : 0;
  return index in component.tabs ? index : 0;
}

/**
 * The questions in `component` and the components inside it, in order. `kept` answers
 * what the customer entered under a key, for the tab each set of tabs shows.
 */
export function questionsIn(
  component: Component,
  kept?: (key: string) => unknown,
): Question[] {
  const inside = (child: Component) => questionsIn(child, kept);
  if ('children' in component) {
    return component.children.flatMap(inside);
  }
  // Only the panel showing is asked (correction 20).
  if (component.type === 'tabs') {
    const shown = shownTabIndex(component, kept?.(component.key));
    return component.tabs[shown]!.children.flatMap(inside);
  }
  return component.type === 'choicePicker' ||
    component.type === 'textField' ||
    component.type === 'checkbox'
    ? [component]
    : [];
}

/**
 * Refuses a choice with `submitOnChoose` that can show beside another question, whichever
 * tabs show: it stands for the step's submit. Answers the most questions `component` can
 * show together, and whether one of them submits.
 */
function checkSubmits(component: Component): { asks: number; submits: boolean } {
  const groups =
    component.type === 'tabs'
      ? component.tabs.map(({ children }) => children)
      : 'children' in component
        ? [component.children]
        : [];
  if (!groups.length) {
    return {
      asks: 'questionId' in component ? 1 : 0,
      submits: component.type === 'choicePicker' && component.submitOnChoose,
    };
  }
  const shown = groups.map((children) => {
    const parts = children.map(checkSubmits);
    const asks = parts.reduce((sum, part) => sum + part.asks, 0);
    if (parts.some((part) => part.submits && asks > part.asks)) {
      invalid();
    }
    return { asks, submits: parts.some(({ submits }) => submits) };
  });
  return {
    asks: Math.max(...shown.map(({ asks }) => asks)),
    submits: shown.some(({ submits }) => submits),
  };
}

/** A duration object (clause 2.3) in ms, within `min` and `max`. */
function duration(value: unknown, min: number, max: number): number {
  const { value: amount, unit } = object(value);
  const ms = { seconds: 1_000, minutes: 60_000, hours: 3_600_000, days: 86_400_000 }[
    string(unit)
  ];
  const total = integer(amount, 0) * (ms ?? invalid());
  return total >= min && total <= max ? total : invalid();
}

/** A condition (clause 10.3): a single comparison, or a group of 2 to 5 of them. */
function condition(value: unknown, inGroup = false): Condition {
  const json = object(value);
  for (const key of ['all', 'any'] as const) {
    if (json[key] !== undefined) {
      if (inGroup || Object.keys(json).length !== 1) {
        invalid();
      }
      const list = array(json[key], 2, 5).map((item) => condition(item, true));
      return key === 'all' ? { all: list } : { any: list };
    }
  }
  if (json.operator === undefined && json.questionId === undefined) {
    // Another way of grouping them, from a later minor version (clause 13.3).
    unknownFeature(Object.keys(json)[0] ?? invalid());
  }
  const operator = string(json.operator) as Operator;
  if (!['exists', 'equals', 'lte', 'gte', 'contains'].includes(operator)) {
    // An operator from a later minor version (clause 13.3).
    unknownFeature(operator);
  }
  const compared = json.value;
  if (
    operator === 'exists'
      ? compared !== undefined
      : !['string', 'number', 'boolean'].includes(typeof compared)
  ) {
    invalid();
  }
  return {
    questionId: id(json.questionId),
    operator,
    value: compared as string | number | boolean | undefined,
  };
}

/** Whether `condition` holds for `answers`; any comparison with no answer is false. */
export function conditionHolds(
  condition: Condition,
  answers: Record<string, unknown>,
): boolean {
  if ('all' in condition) {
    return condition.all.every((part) => conditionHolds(part, answers));
  }
  if ('any' in condition) {
    return condition.any.some((part) => conditionHolds(part, answers));
  }
  const answer = answers[condition.questionId];
  const { value } = condition;
  switch (condition.operator) {
    case 'exists':
      return answer !== undefined;
    case 'equals':
      return answer === value;
    case 'lte':
      return typeof answer === 'number' && typeof value === 'number' && answer <= value;
    case 'gte':
      return typeof answer === 'number' && typeof value === 'number' && answer >= value;
    case 'contains':
      return Array.isArray(answer) && answer.includes(value);
  }
}

/** A linear gradient of 2 to 5 colours (correction 16). */
function gradient(value: unknown): Gradient | undefined {
  if (value === undefined) {
    return undefined;
  }
  const json = object(value);
  if (string(json.type) !== 'linear') {
    // From a later minor version, and only its look: drawn without it (clause 13.3).
    return undefined;
  }
  return {
    angle: integer(json.angle, 0, 359),
    stops: array(json.stops, 2, 5).map((item) => {
      const stop = object(item);
      return { color: colorValue(stop.color) ?? invalid(), at: integer(stop.at, 0, 100) };
    }),
  };
}

function padding(value: unknown): number | number[] | undefined {
  if (Array.isArray(value)) {
    return array(value, 4, 4).map((side) => integer(side, 0, 64));
  }
  return optionalInteger(value, 0, 64);
}

/** A component's actions. One this SDK doesn't know makes the component unknown. */
function actions(value: unknown, context: ReadContext): Action[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  return array(value, 1, 5).map((item): Action => {
    const action = object(item);
    const type = string(action.type);
    switch (type) {
      case 'openUrl':
        return {
          type,
          url: string(action.url, 2048, 1),
          answerParameters:
            action.answerParameters === undefined
              ? undefined
              : array(action.answerParameters, 1, 5).map((item) => {
                  const parameter = object(item);
                  const name = string(parameter.name);
                  const questionId = id(parameter.questionId);
                  context.passed.push(questionId);
                  return /^[\w.-]{1,100}$/.test(name) ? { name, questionId } : invalid();
                }),
        };
      case 'dismiss':
        return { type };
      case 'track':
        return {
          type,
          name: string(action.name, 100, 1),
          properties:
            action.properties === undefined ? undefined : object(action.properties),
        };
      case 'goToStep': {
        const stepId = id(action.stepId);
        const branches =
          action.branches === undefined
            ? undefined
            : array(action.branches, 0, 5).map((item) => {
                const branch = object(item);
                return { when: condition(branch.when), stepId: id(branch.stepId) };
              });
        context.stepIds.push(stepId, ...(branches ?? []).map((branch) => branch.stepId));
        return { type, stepId, branches };
      }
      case 'back':
      case 'submit':
      case 'requestReview':
      case 'complete':
        return { type };
      case 'requestPushPermission':
        // Without push set up, an action this SDK doesn't recognise (clause 9.7).
        if (!context.allowed.push) {
          throw new UnknownFeature(type);
        }
        return { type, marketingConsent: action.marketingConsent === true };
      case 'setAttribute': {
        const { value } = action;
        if (!['string', 'number', 'boolean'].includes(typeof value)) {
          invalid();
        }
        return {
          type,
          name: string(action.name, 100, 1),
          value: value as string | number | boolean,
        };
      }
      case 'copyText':
        return { type, text: string(action.text, 200, 1) };
      case 'snooze':
        return { type, ms: duration(action.for, 3_600_000, 30 * 86_400_000) };
      case 'showMessage':
        // Kirora reads which message from its own copy: the SDK names nothing.
        string(action.templateId, 36, 36);
        if (action.mode !== undefined) {
          string(action.mode);
        }
        return { type };
      case 'performAction': {
        const valueQuestionId =
          action.valueQuestionId === undefined ? undefined : id(action.valueQuestionId);
        if (valueQuestionId) {
          context.passed.push(valueQuestionId);
        }
        return {
          type,
          action: string(action.action, 100, 1),
          value: action.value === undefined ? undefined : string(action.value, 1000),
          valueQuestionId,
        };
      }
      default:
        throw new UnknownFeature(type);
    }
  });
}

/**
 * The element an inline message shows in, or a tooltip beside, on step `stepId` (the
 * first when absent): `null` when it isn't on the page, `undefined` for a message that
 * needs none (clauses 5.4 and 5.5). A tour's step has its own (correction 17).
 */
export function anchorOf(
  { display, steps }: Delivery,
  stepId = steps[0]!.id,
): HTMLElement | null | undefined {
  const { placementId } = display;
  const elementId =
    steps.find(({ id }) => id === stepId)?.target?.elementId ?? display.elementId;
  // Ids are letters, digits, `_` and `-`: safe in a selector.
  return placementId
    ? document.querySelector<HTMLElement>(`[data-kirora-placement="${placementId}"]`)
    : elementId
      ? document.querySelector<HTMLElement>(`[data-kirora-element="${elementId}"]`)
      : undefined;
}

/** The longest address a page rule's regular expression is tried on. */
const MAX_TESTED_LENGTH = 2048;
/** About how many steps a regular expression may take: a third of a second at the worst. */
const MAX_REGEX_STEPS = 2e7;

/**
 * Whether `pattern` can be tried on an address, as nothing can stop a regular expression
 * once it runs. Never for a repeated group whose contents vary, such as `(a+)+`, whose
 * time doubles with each letter: Kirora refuses those now, but may hold older ones.
 * Otherwise each repeat, such as `.*`, multiplies the time by the address's length, and
 * each choice, such as `a?`, doubles it.
 */
function patternGuard(pattern: string): (address: string) => boolean {
  const tokens =
    pattern.match(/\\.|\[(?:\\.|[^\]])*\]|\(\??|\{\d+(?:,\d*)?\}|[^]/g) ?? [];
  const isRepeat = (token = '') => /^([*+?]|\{\d+(,\d*)?\})$/.test(token);
  /** Whether what each open group matches varies, the innermost last. */
  const varies = [false];
  let loops = 0;
  let weight = 1;
  // Tried from each letter, or each that is its first (such as a slash), unless it's tied
  // to the start.
  let from = isRepeat(tokens[1])
    ? ''
    : (/^(?:\\(?=\W))?([^\\[(.^$|])$/.exec(tokens[0] ?? '')?.[1] ?? '');
  let anchored = tokens[0] === '^';
  for (const [index, token] of tokens.entries()) {
    if (token[0] === '(') {
      varies.push(false);
      continue;
    }
    let vary = /^([*+?|]|\{\d+,\d*\})$/.test(token);
    if (token === '|' && varies.length === 1) {
      anchored = false;
      from = '';
    }
    if (token === '?' ? !isRepeat(tokens[index - 1]) : token === '|') {
      // A group's choices count once: only one of them goes on.
      weight *= token === '|' && varies[varies.length - 1] ? 1 : 2;
    } else if (vary && token !== '?') {
      weight /= ++loops;
    }
    if (token === ')') {
      vary = varies.pop()!;
      if (vary && /^([*+]|\{(?!(0,)?[01]\}).+)$/.test(tokens[index + 1] ?? '')) {
        return () => false;
      }
    }
    if (vary) {
      varies[varies.length - 1] = true;
    }
  }
  return (address) => {
    const { length } = address;
    const starts = anchored
      ? 1
      : Math.min(length / (loops + 1), from ? address.split(from).length : length);
    return (
      length <= MAX_TESTED_LENGTH && starts * length ** loops * weight <= MAX_REGEX_STEPS
    );
  };
}

/**
 * Whether `text` is `pattern`, in which an asterisk stands for any text. Not a regular
 * expression, which several asterisks and a long address could keep busy for seconds.
 */
function matchesWildcards(pattern: string, text: string): boolean {
  const parts = pattern.split('*');
  const first = parts.shift()!;
  const last = parts.pop();
  if (last === undefined) {
    return text === first;
  }
  if (!text.startsWith(first)) {
    return false;
  }
  let at = first.length;
  for (const part of parts) {
    const found = text.indexOf(part, at);
    if (found === -1) {
      return false;
    }
    at = found + part.length;
  }
  return text.length - last.length >= at && text.endsWith(last);
}

/**
 * Whether the page's path matches `rules` (clause 4.4): no exclude rule matches, and an
 * include rule does if there are any. An asterisk stands for any text.
 */
export function matchesPage(
  rules: Delivery['pageRules'],
  path: string,
  query: string,
  host = '',
): boolean {
  if (!rules) {
    return true;
  }
  // Only on the domains listed, if any; `*.` stands for any subdomain.
  const domain = host.toLowerCase();
  if (
    rules.domains &&
    !rules.domains.some((name) =>
      name.startsWith('*.') ? domain.endsWith(name.slice(1)) : domain === name,
    )
  ) {
    return false;
  }
  // A slash at the end is ignored, in the page's path and the rule's, except for the root.
  const withoutSlash = (value: string) =>
    value.length > 1 ? value.replace(/\/$/, '') : value;
  const trimmed = withoutSlash(path);
  // `/docs/*` also covers `/docs/` itself, whose slash was just dropped.
  const paths = trimmed === '/' ? [trimmed] : [trimmed, `${trimmed}/`];
  /** `unsure`: what a pattern too slow to try on this address is taken for. */
  const matches = (rule: PageRule, unsure: boolean) => {
    if (rule.platform !== 'web' && rule.platform !== 'any') {
      return false;
    }
    // A pattern is matched against the path, and the query when it asks for a `?`.
    if (rule.regex) {
      const tested = rule.value.includes('\\?') ? path + query : path;
      // Anyone can make a link this long, and a pattern may take far longer on it.
      return rule.triable!(tested) ? rule.regex.test(tested) : unsure;
    }
    const queryAt = rule.value.indexOf('?');
    const value =
      queryAt === -1
        ? withoutSlash(rule.value)
        : withoutSlash(rule.value.slice(0, queryAt)) + rule.value.slice(queryAt);
    return paths.some((candidate) =>
      matchesWildcards(value, queryAt === -1 ? candidate : candidate + query),
    );
  };
  // Unsure, it isn't shown: better than on a page it was to stay off.
  if (rules.exclude?.some((rule) => matches(rule, true))) {
    return false;
  }
  return (
    rules.include === undefined || rules.include.some((rule) => matches(rule, false))
  );
}

/** An inbox entry (clause 5.6), with whether the customer has read it. */
export type InboxEntry = {
  messageId: string;
  dispatchId: string;
  revision: number;
  /** Epoch ms. */
  expiresAt: number;
  /** Epoch ms. */
  sentAt: number;
  language: string;
  direction: 'ltr' | 'rtl';
  title: string;
  body?: string;
  imageUrl?: string;
  /** A small square image beside the title. */
  iconUrl?: string;
  /** The icon drawn in this colour, and the fill behind it (format 6.21). */
  iconColor?: string;
  iconBackgroundColor?: string;
  actionUrl?: string;
  buttons: { title: string; url: string }[];
  read: boolean;
  /** The customer may delete it: the workspace allows it and it isn't transactional. */
  deletable: boolean;
};

/** An inbox colour: a hex, or one of the eight colours every inbox look has (6.21). */
function inboxColor(value: unknown): string | undefined {
  const name = colorValue(value);
  return !name ||
    name.startsWith('#') ||
    [
      'background',
      'text',
      'accent',
      'buttonText',
      'error',
      'accentSoft',
      'mutedText',
      'divider',
    ].includes(name)
    ? name
    : invalid();
}

/** Words and addresses of an entry together, at most (clause 18). */
const MAX_ENTRY_BYTES = 2048;

/**
 * Checks an inbox delivery as received (clause 5.6): its format, its words within the
 * limits, and none of what only a message on screen has. Undefined when it can't be held,
 * with the reason logged: never the message's words.
 */
export function checkInboxEntry(
  raw: unknown,
  read: unknown,
  deletable: unknown,
  log: Log,
): InboxEntry | undefined {
  let messageId = 'with no valid id';
  const leaveOut = (reason: string) => {
    log('debug', `Inbox message ${messageId} left out: ${reason}`);
    return undefined;
  };
  try {
    const json = object(typeof raw === 'string' ? JSON.parse(raw) : raw);
    messageId = id(json.messageId);
    if (string(json.format).split('.')[0] !== FORMAT.split('.')[0]) {
      return leaveOut('its format is not supported');
    }
    const display = object(json.display);
    if (
      display.mode !== 'inbox' ||
      ['steps', 'theme', 'pageRules', 'animation', 'trigger'].some((name) => name in json)
    ) {
      return leaveOut('it is not an inbox message');
    }
    const link = (value: unknown) => string(value, 2048, 1);
    const entry: InboxEntry = {
      messageId,
      dispatchId: id(json.dispatchId),
      revision: integer(json.revision, 1),
      expiresAt: Date.parse(string(json.expiresAt)),
      sentAt: Date.parse(string(display.sentAt)),
      language: string(json.language, 35, 2),
      direction: choice(json.direction, ['ltr', 'rtl'], 'ltr'),
      title: string(display.title, 120, 1),
      body: optionalString(display.body),
      imageUrl: display.imageUrl === undefined ? undefined : https(display.imageUrl),
      iconUrl: display.iconUrl === undefined ? undefined : https(display.iconUrl),
      iconColor: inboxColor(display.iconColor),
      iconBackgroundColor: inboxColor(display.iconBackgroundColor),
      actionUrl: display.actionUrl === undefined ? undefined : link(display.actionUrl),
      buttons: (display.buttons === undefined ? [] : array(display.buttons, 1, 2)).map(
        (button) => {
          const { title, url } = object(button);
          return { title: string(title, 60, 1), url: link(url) };
        },
      ),
      read: read === true,
      deletable: deletable === true,
    };
    const words = [
      entry.title,
      entry.body,
      entry.imageUrl,
      entry.iconUrl,
      entry.actionUrl,
    ].concat(entry.buttons.flatMap(({ title, url }) => [title, url]));
    if (utf8Length(words.join('')) > MAX_ENTRY_BYTES) {
      return leaveOut('it is too large');
    }
    if (Number.isNaN(entry.expiresAt) || Number.isNaN(entry.sentAt)) {
      invalid();
    }
    return entry;
  } catch {
    return leaveOut('it is not valid');
  }
}

/** The workspace's inbox settings (Template clause 5.3), as Kirora sends them. */
export type InboxSettings = {
  /**
   * The inbox's labels, each by language: the workspace's words over Kirora's own. A
   * label missing here, or in every language the page asks for, uses the SDK's English.
   */
  labels?: Record<string, Record<string, string>>;
  /** bell, envelope, or an https image address. */
  icon: string;
  position: 'inline' | 'topStart' | 'topEnd' | 'bottomStart' | 'bottomEnd';
  unreadIndicatorColor: string;
  /** Kirora's inbox button shows how many messages are unread. */
  showUnreadCount: boolean;
  theme: Theme;
};

/** Checks the inbox settings and default theme from `connected`, or undefined. */
export function checkInboxSettings(raw: unknown): InboxSettings | undefined {
  try {
    const json = object(raw);
    const settings = object(json.settings);
    // A label that isn't right is left out, so the SDK's own words show for it.
    const labels: Record<string, Record<string, string>> = {};
    for (const [name, value] of Object.entries(object(settings.labels ?? {}))) {
      try {
        const byLanguage: Record<string, string> = {};
        for (const [language, text] of Object.entries(object(value))) {
          byLanguage[language] = string(text, 200, 1);
        }
        labels[name] = byLanguage;
      } catch {
        // Left out.
      }
    }
    const icon = settings.icon ?? 'bell';
    return {
      labels,
      icon: icon === 'bell' || icon === 'envelope' ? icon : https(icon),
      position: choice(
        settings.position,
        ['inline', 'topStart', 'topEnd', 'bottomStart', 'bottomEnd'],
        'inline',
      ),
      unreadIndicatorColor: colorName(settings.unreadIndicatorColor) ?? 'accent',
      showUnreadCount: settings.showUnreadCount !== false,
      theme: theme(object(json.theme)),
    };
  } catch {
    return undefined;
  }
}
