// What a customer entered in a question, and the answer it gives (Message Format clauses
// 6.8, 6.9, 6.12, 10.1 and 10.2).

import type { Component, OptionValue, Question, Step } from './delivery.js';

/** What a control holds: the selected values, the text, or whether the box is ticked. */
export type Entry = OptionValue[] | string | boolean;

/** An answer that counts (clause 10.1). */
export type Answer = OptionValue | OptionValue[] | string | number | boolean;

/** What an entry comes to: an answer, nothing, or an entry that isn't valid. */
type Outcome = { answer: Answer } | { empty: true } | { invalid: true };

const EMPTY: Outcome = { empty: true };
const INVALID: Outcome = { invalid: true };

/** `text` with Arabic and Persian digits as 0 to 9, as those keyboards type them. */
const toAsciiDigits = (text: string): string =>
  text.replace(/[\u0660-\u0669\u06F0-\u06F9]/g, (digit) =>
    String(digit.charCodeAt(0) & 15),
  );

/**
 * `text` cut to `max` UTF-16 units, as a field's maxlength counts and Kirora checks
 * (1,000 at most), without leaving half an emoji.
 */
export function truncate(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  const cut = text.slice(0, max);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

/** What `entries` hold for the questions, options and tabs that `steps` have. */
export function stillAsked(
  steps: Step[],
  entries: Record<string, Entry>,
): [string, Entry][] {
  const kept = new Map<string, Entry>();
  const keep = (key: string, fits: (entry: Entry) => boolean) => {
    const entry = entries[key];
    if (entry !== undefined && fits(entry)) {
      kept.set(key, entry);
    }
  };
  const isText = (entry: Entry) => typeof entry === 'string';
  const look = (component: Component): void => {
    if ('children' in component) {
      component.children.forEach(look);
    } else if (component.type === 'tabs') {
      keep(component.key, Array.isArray);
      component.tabs.forEach(({ children }) => children.forEach(look));
    } else if (component.type === 'choicePicker') {
      const { key, options } = component;
      keep(
        key,
        (entry) =>
          Array.isArray(entry) && options.some(({ value }) => entry.includes(value)),
      );
      options.forEach(({ text }) => text && keep(text.questionId, isText));
    } else if (component.type === 'textField') {
      keep(component.key, isText);
    } else if (component.type === 'checkbox') {
      keep(component.key, (entry) => typeof entry === 'boolean');
    }
  };
  steps.forEach(({ root }) => look(root));
  return [...kept];
}

/** The outcome of `entry` in `question`, reading numbers as `language` writes them. */
export function outcomeOf(
  question: Question,
  entry: Entry | undefined,
  language: string,
): Outcome {
  if (question.type === 'checkbox') {
    // A box on the path is always answered, ticked or not (clause 10.1).
    return { answer: entry === true };
  }
  if (question.type === 'choicePicker') {
    // Only what it still offers: a newer revision may have dropped one chosen before.
    const selected = Array.isArray(entry)
      ? question.options
          .map(({ value }) => value)
          .filter((value) => entry.includes(value))
      : [];
    if (selected.length === 0) {
      return EMPTY;
    }
    if (!question.multiple) {
      return { answer: selected[0]! };
    }
    return selected.length < question.minSelections ? INVALID : { answer: selected };
  }
  const text = typeof entry === 'string' ? entry.trim() : '';
  if (text === '') {
    return EMPTY;
  }
  switch (question.inputType) {
    case 'text':
      // Counted as people see characters, so an emoji is one.
      return Array.from(text).length < (question.minLength ?? 0)
        ? INVALID
        : { answer: truncate(text, question.maxLength) };
    case 'email': {
      // Up to 254 characters, no white space, one @, and a domain of two or more parts.
      const [local, domain, extra] = text.split('@');
      const parts = domain?.split('.') ?? [];
      return text.length <= 254 &&
        !/\s/.test(text) &&
        extra === undefined &&
        local &&
        parts.length >= 2 &&
        parts.every(Boolean)
        ? { answer: text }
        : INVALID;
    }
    case 'phone': {
      const digits = toAsciiDigits(text).replace(/[\s.()-]/g, '');
      return /^\+?\d{7,15}$/.test(digits) ? { answer: digits } : INVALID;
    }
    case 'number': {
      const number = parseNumber(text, language);
      const decimals = number === undefined ? 0 : (number.split('.')[1] ?? '').length;
      const value = Number(number);
      return number !== undefined &&
        decimals <= question.decimalPlaces &&
        value >= (question.minValue ?? -Infinity) &&
        value <= (question.maxValue ?? Infinity)
        ? { answer: value }
        : INVALID;
    }
  }
}

/**
 * `text` as a plain decimal number, such as `-1234.5`: read with `language`'s decimal
 * separator, its grouping separator ignored, so 25,000 is 25000 in English (clause 6.9).
 * A comma or dot that can't be grouping is the decimal separator of another language, as
 * in 3,5.
 */
function parseNumber(text: string, language: string): string | undefined {
  let group = ',';
  let decimal = '.';
  try {
    for (const part of new Intl.NumberFormat(language).formatToParts(12345.6)) {
      if (part.type === 'group') {
        group = part.value;
      } else if (part.type === 'decimal') {
        decimal = part.value;
      }
    }
  } catch {
    // A language the browser doesn't know: English separators.
  }
  // A narrow or ordinary space for a space-like separator, as people type either.
  const plain = (value: string) => (/\s/.test(value) ? ' ' : value);
  const typed = toAsciiDigits(text).replace(/\s/g, ' ').replace(/^−/, '-');
  const between = plain(group);
  const isGrouped = (whole: string) =>
    /^-?\d{1,3}(,\d{2,3})*,\d{3}$/.test(whole.split(between).join());
  let parts = typed.split(plain(decimal));
  const marks = typed.match(/[.,]/g);
  if (
    parts.length === 1 &&
    marks?.length === 1 &&
    (marks[0] !== between || !isGrouped(typed))
  ) {
    parts = typed.split(marks[0]);
  }
  if (isGrouped(parts[0]!)) {
    parts[0] = parts[0]!.split(between).join('');
  }
  const number = parts.join('.');
  return /^-?\d+(\.\d+)?$/.test(number) ? number : undefined;
}

/**
 * A country's letters, and what starts its numbers only when they're dialled at home: one
 * 0, but in these countries something else, or nothing.
 */
const DOMESTIC_PREFIX =
  /^(HU(06)?|(RU|KZ)(8(?=\d{10}$))?|TM(8(?=\d{8}$))?|BY(80(?=\d{9}$))?|IT|SM|VA|BJ|CG|CI|GA|..0?)/;

/**
 * A phone number as typed, with the country chosen beside it: the country's code goes
 * before it, without what is dialled only at home (the rule every SDK shares). With a +
 * or 00 of its own, it's already whole; without a country, it's as typed, and Kirora
 * reads it in the workspace's country.
 */
export function phoneNumber(typed: string, country?: [string, string]): string {
  const number = toAsciiDigits(typed.trim());
  if (!number || !country || number.startsWith('+')) {
    return number;
  }
  // Without spaces, dots, dashes and brackets, so "(07700) 900123" loses its 0 too.
  const digits = number.replace(/[\s.()-]/g, '');
  if (digits.startsWith('00')) {
    return `+${digits.slice(2)}`;
  }
  const [letters, code] = country;
  // Dialled at home with the country's own code before it, as in the US and Canada.
  if (code === '1' && /^1\d{10}$/.test(digits)) {
    return `+${digits}`;
  }
  const local = (letters + digits)
    // A mobile in Argentina: 15 after the area code at home, 9 before it from abroad.
    .replace(/^AR0?(?=\d{12}$)(11|(?!11)\d{3,4}?)15/, 'AR9$1')
    .replace(DOMESTIC_PREFIX, '');
  return `+${code}${local}`;
}

/**
 * The message to show for `question`, or `undefined` if it doesn't block a step: an entry
 * that isn't valid, or a required one with nothing entered (clause 10.2). Without the
 * message's own words, English ones (clause 6.1).
 */
export function problemOf(question: Question, outcome: Outcome): string | undefined {
  if ('invalid' in outcome) {
    if (question.type === 'checkbox') {
      return undefined;
    }
    if (question.invalidMessage) {
      return question.invalidMessage;
    }
    if (question.type === 'choicePicker') {
      return `Choose at least ${question.minSelections} options`;
    }
    return {
      text: `Enter at least ${question.minLength} ${question.minLength === 1 ? 'character' : 'characters'}`,
      email: 'Enter a valid email address',
      phone: 'Enter a valid phone number',
      number: 'Enter a valid number',
    }[question.inputType];
  }
  const missing = 'empty' in outcome || (question.type === 'checkbox' && !outcome.answer);
  if (question.required && missing) {
    return (
      question.requiredMessage ??
      (question.type === 'checkbox'
        ? 'Tick this box to continue'
        : 'Answer this question')
    );
  }
  return undefined;
}
