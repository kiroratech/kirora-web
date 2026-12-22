// Draws a message's questions and their controls (Message Format clauses 6.8, 6.9 and
// 6.12): fields, options in every style, lists that open, and what's wrong with an answer.

import type { DrawContext } from './components.js';
import type { OtherText, Question } from './delivery.js';
import {
  SHADOWS,
  BORDER_COLOR,
  EDGE_COLOR,
  ACCENT_SOFT_COLOR,
  type Style,
  h,
  px,
  color,
  interactive,
  onWidthChange,
  TICK,
  ALERT,
  svg,
} from './dom.js';
import { FOCUSABLE } from './focus.js';
import { phoneNumber, type Entry } from './questions.js';

/** The faces of an emoji rating, from unhappy to happy (correction 16). */
const FACES_3 = ['\u{1F61E}', '\u{1F610}', '\u{1F60A}'];
const FACES_5 = ['\u{1F620}', '\u{1F61E}', '\u{1F610}', '\u{1F642}', '\u{1F604}'];
/** Each phone question's country and number as the customer left them. */
const phoneEntries = new WeakMap<object, { country?: string; typed: string }>();

/** A choice question's options in a new order, when it asks for that (clause 6.8). */
function shuffledIfAsked<Choices extends { shuffleOptions: boolean; options: unknown[] }>(
  question: Choices,
): Choices {
  if (!question.shuffleOptions) {
    return question;
  }
  const options = [...question.options];
  for (let index = options.length - 1; index > 0; index--) {
    const other = Math.floor(Math.random() * (index + 1));
    [options[index], options[other]] = [options[other]!, options[index]!];
  }
  return { ...question, options };
}

/** Numbers each dropdown's list, for the ids that tie it to its field. */
let dropdownCount = 0;

/** A star for the stars display style. */
const star = () =>
  svg(
    'M12 2.5l2.94 5.96 6.56.95-4.75 4.63 1.12 6.54L12 17.5l-5.87 3.08 1.12-6.54L2.5 9.41l6.56-.95z',
    36,
    1.5,
  );

/** What draws a question of the message `drawContext` draws. */
export function questionControls({
  theme,
  handlers,
  direction,
  language,
  scale,
  stops,
  fields,
  textStyle,
  drawSpan,
}: DrawContext): (question: Question) => HTMLElement {
  /** A text field and a dropdown: text never below 16, which stops phones zooming in. */
  const FIELD_STYLE: Style = {
    width: '100%',
    'min-height': '48px',
    font: 'inherit',
    'font-size': `${Math.max(theme.baseFontSize, 16)}px`,
    color: 'inherit',
    background: 'transparent',
    border: `var(--k-edge-width,1px) solid ${EDGE_COLOR}`,
    'border-radius': px(theme.borderRadius),
    outline: 'none',
    transition: 'border-color .12s, box-shadow .12s',
  };
  /** A field in focus: its border turns the accent colour and 2 wide (clause 8.4). */
  const focusable = (field: HTMLElement) => {
    // focusin: a field holding others, such as a phone number's, shows it for either.
    field.addEventListener('focusin', () => {
      field.style.borderColor = 'var(--k-accent)';
      field.style.boxShadow = 'inset 0 0 0 1px var(--k-accent)';
    });
    field.addEventListener('focusout', () => {
      field.style.borderColor = '';
      field.style.boxShadow = '';
    });
  };
  return drawQuestion;

  /** A question: its control, and below it the problem that blocks its step (10.2). */
  function drawQuestion(question: Question): HTMLElement {
    const { key } = question;
    const wrapper = h('div', {
      display: 'flex',
      'flex-direction': 'column',
      // Its size, weight and spacing, inherited by the label and options; the colour
      // goes through the theme's text variable below, which they read.
      ...textStyle({ ...question, textColor: undefined }),
    });
    // The question's own text colour stands in for the theme's, inside it alone.
    if (question.textColor && question.textColor !== 'text') {
      wrapper.style.setProperty('--k-text', color(question.textColor)!);
    }
    const checkbox = question.type === 'checkbox';
    // Its label above it when asked for, with a mark when an answer is required.
    if (question.showLabel && !checkbox) {
      const label = h('p', {
        'margin-bottom': '6px',
        'font-size': scale(16),
        'line-height': '1.375',
        'font-weight': '600',
      });
      label.textContent = question.label;
      if (question.required) {
        const mark = h('span', { color: 'var(--k-error)' }, { 'aria-hidden': 'true' });
        mark.textContent = ' *';
        label.append(mark);
      }
      label.setAttribute('aria-hidden', 'true');
      wrapper.append(label);
    }
    const problem = h('p', {
      display: 'none',
      'align-items': 'flex-start',
      'margin-top': '6px',
      // Under a checkbox, level with its words; elsewhere, after an icon.
      'margin-inline-start': checkbox ? '36px' : undefined,
      'font-size': scale(14),
      'line-height': '1.43',
      color: 'var(--k-error)',
    });
    const problemIcon = svg(ALERT, 16);
    problemIcon.style.flexShrink = '0';
    problemIcon.style.marginTop = '2px';
    problemIcon.style.marginInlineEnd = '6px';
    const problemText = h('span', {});
    if (!checkbox) {
      problem.append(problemIcon);
    }
    problem.append(problemText);
    const problemId = `k-problem-${key}`;
    problem.id = problemId;
    // A new entry takes the problem away (clause 10.2).
    const enter = (entry: Entry) => {
      handlers.entered(key, entry);
      showProblem(undefined);
    };
    // An "Other" option's words, asked for below while it's chosen (correction 16).
    const sends = question.type === 'choicePicker' && question.submitOnChoose;
    const other =
      question.type === 'choicePicker'
        ? question.options.find(({ text }) => text)
        : undefined;
    const otherField = other && drawOther(other.label, other.text!, sends);
    const showOther = (entry: Entry | undefined) => {
      if (other && otherField) {
        otherField.style.display =
          Array.isArray(entry) && entry.includes(other.value) ? '' : 'none';
      }
    };
    showOther(handlers.entry(key));
    const choose = (entry: Entry) => {
      enter(entry);
      showOther(entry);
      // An option that asks for words waits for them: Enter sends.
      if (
        sends &&
        (entry as unknown[]).length &&
        !(other && (entry as unknown[]).includes(other.value))
      ) {
        handlers.submit();
      }
    };
    const control =
      question.type === 'textField'
        ? drawTextField(question, enter)
        : checkbox
          ? drawCheckbox(question, enter)
          : question.displayStyle === 'dropdown'
            ? drawDropdown(shuffledIfAsked(question), choose)
            : drawChoices(shuffledIfAsked(question), choose);
    wrapper.append(control);
    if (otherField) {
      wrapper.append(otherField);
    }
    wrapper.append(problem);

    // The element exposed as invalid, and focused first: a text field's own input.
    const field =
      control.querySelector<HTMLElement>('[data-k-field]') ??
      control.querySelector<HTMLElement>(
        'input,textarea,[role=combobox],[role=radiogroup],[role=group],[role=checkbox]',
      ) ??
      control;
    if (question.required) {
      field.setAttribute('aria-required', 'true');
    }

    /** What describes the control already, such as the ends of a scale. */
    const described = field.getAttribute('aria-describedby');
    function showProblem(message: string | undefined): void {
      // Each control's own edge turns the error colour and 2 wide (clause 10.2): a
      // field's border, a list option's mark, each star's, a checkbox's box. Never a box
      // round the question.
      if (message) {
        wrapper.style.setProperty('--k-edge', 'var(--k-error)');
        wrapper.style.setProperty('--k-edge-width', '2px');
      } else {
        wrapper.style.removeProperty('--k-edge');
        wrapper.style.removeProperty('--k-edge-width');
      }
      problem.style.display = message ? 'flex' : 'none';
      // Set anew, so assistive technology announces it again.
      problemText.textContent = message ?? '';
      problem.setAttribute('role', message ? 'alert' : 'none');
      if (message) {
        field.setAttribute('aria-invalid', 'true');
      } else {
        field.removeAttribute('aria-invalid');
      }
      const ids = [described, message && problemId].filter(Boolean).join(' ');
      if (ids) {
        field.setAttribute('aria-describedby', ids);
      } else {
        field.removeAttribute('aria-describedby');
      }
    }
    fields.set(key, {
      showProblem,
      focus: () =>
        (field.matches(FOCUSABLE)
          ? field
          : field.querySelector<HTMLElement>(FOCUSABLE)
        )?.focus(),
    });
    return wrapper;
  }

  /**
   * The words an "Other" option asks for: a one-line field 8 below the options, named by
   * the option's label, its words answered under their own id.
   */
  function drawOther(
    label: string,
    { questionId, placeholder, maxLength }: OtherText,
    sends: boolean,
  ): HTMLElement {
    const field = drawTextField(
      {
        type: 'textField',
        questionId,
        key: questionId,
        label,
        showLabel: false,
        required: false,
        inputType: 'text',
        placeholder,
        lines: 1,
        maxLength,
        decimalPlaces: 0,
      },
      (entry) => handlers.entered(questionId, entry),
    );
    field.style.marginTop = '8px';
    if (sends) {
      const input = field.querySelector('input')!;
      input.setAttribute('enterkeyhint', 'send');
      input.addEventListener('keydown', (event) => {
        // Not one that only ends composing a word, as in Japanese: 229 in Safari.
        if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229) {
          handlers.submit();
        }
      });
    }
    return field;
  }

  /** A text field, with its placeholder drawn over it while empty (clause 6.9). */
  function drawTextField(
    question: Extract<Question, { type: 'textField' }>,
    enter: (entry: Entry) => void,
  ): HTMLElement {
    const { inputType, countries } = question;
    if (countries) {
      return drawPhone(question, countries, enter);
    }
    const multiline = question.lines > 1;
    const wrapper = h('div', {
      position: 'relative',
      'border-radius': px(theme.borderRadius),
    });
    // An address or a number reads left to right, even in an rtl message.
    const latin = inputType !== 'text';
    const field = h(
      multiline ? 'textarea' : 'input',
      {
        ...FIELD_STYLE,
        display: 'block',
        padding: '12px 15px',
        'line-height': '1.375',
        'min-height': multiline ? '92px' : FIELD_STYLE['min-height'],
        resize: multiline ? 'vertical' : undefined,
        'text-align': latin && direction === 'rtl' ? 'right' : undefined,
      },
      {
        'aria-label': question.label,
        dir: latin ? 'ltr' : 'auto',
        // The matching on-screen keyboard and filling in (clause 6.9).
        ...(multiline
          ? { rows: String(question.lines) }
          : {
              type: { text: 'text', email: 'email', phone: 'tel', number: 'text' }[
                inputType
              ],
            }),
        ...(inputType === 'number'
          ? { inputmode: question.decimalPlaces > 0 ? 'decimal' : 'numeric' }
          : {}),
        autocomplete:
          question.autocomplete ??
          (inputType === 'email' ? 'email' : inputType === 'phone' ? 'tel' : 'off'),
        ...(inputType === 'email' ? { autocapitalize: 'off', spellcheck: 'false' } : {}),
        ...(inputType === 'text' ? { maxlength: String(question.maxLength) } : {}),
      },
    ) as HTMLInputElement | HTMLTextAreaElement;
    const entry = handlers.entry(question.key);
    field.value = typeof entry === 'string' ? entry : '';
    // `::placeholder` can only be styled in a style sheet, which a site's CSP may block.
    const placeholder = h(
      'span',
      {
        position: 'absolute',
        top: '0',
        left: '0',
        right: '0',
        padding: '13px 16px',
        'font-size': FIELD_STYLE['font-size'],
        'line-height': '1.375',
        color: 'var(--k-text-65)',
        'pointer-events': 'none',
        // A one-line field's placeholder stays on its line; a longer field's wraps.
        'white-space': multiline ? 'normal' : 'nowrap',
        overflow: 'hidden',
        'text-overflow': 'ellipsis',
        'text-align': latin && direction === 'rtl' ? 'right' : 'start',
      },
      { 'aria-hidden': 'true', dir: latin ? 'ltr' : 'auto' },
    );
    placeholder.textContent = question.placeholder ?? '';
    const showPlaceholder = () => {
      placeholder.style.display = field.value ? 'none' : 'block';
    };
    showPlaceholder();
    focusable(field);
    field.addEventListener('input', () => {
      showPlaceholder();
      enter(field.value);
    });
    wrapper.append(field, placeholder);
    return wrapper;
  }

  /**
   * One choice from a list that opens below the field: a combobox in the WAI-ARIA
   * "select only" pattern, as drawn on the Questions board. With more than 10 options, a
   * search box above them narrows the list. A question that isn't required can be
   * cleared by choosing the placeholder again.
   */
  function drawDropdown(
    question: Extract<Question, { type: 'choicePicker' }>,
    enter: (entry: Entry) => void,
  ): HTMLElement {
    const placeholder = question.placeholder ?? 'Choose an option';
    const entry = handlers.entry(question.key);
    const wrapper = h('div', {});
    const trigger = h(
      'button',
      {
        ...FIELD_STYLE,
        display: 'flex',
        'align-items': 'center',
        padding: '0 14px 0 15px',
        'text-align': 'start',
        cursor: 'pointer',
      },
      { 'aria-label': question.label },
    );
    focusable(trigger);
    const shown = h('span', { flex: '1 1 auto', 'min-width': '0' });
    trigger.append(shown);
    wrapper.append(trigger);
    drawList(
      {
        label: question.label,
        names: question.options.map(({ label }) => label),
        chosen: question.options.findIndex(
          ({ value }) => Array.isArray(entry) && value === entry[0],
        ),
        // Index -1 is the placeholder row, where it can be chosen.
        placeholder: question.required ? undefined : placeholder,
        show(chosen) {
          shown.textContent = chosen >= 0 ? question.options[chosen]!.label : placeholder;
          shown.style.color = chosen >= 0 ? '' : 'var(--k-text-65)';
        },
        choose(chosen) {
          enter(chosen >= 0 ? [question.options[chosen]!.value] : []);
        },
      },
      trigger,
      wrapper,
      20,
    );
    return wrapper;
  }

  /**
   * A phone number with its country, as on the Questions board: the country's letters and
   * dialling code at the start, which open the list of countries, then the number. The
   * answer is the whole number, such as +447700900123, read by Kirora; one typed with a
   * leading + keeps its own code.
   */
  function drawPhone(
    question: Extract<Question, { type: 'textField' }>,
    countries: [string, string][],
    enter: (entry: Entry) => void,
  ): HTMLElement {
    // Named in the message's language where the browser can (not before Safari 14.1).
    let named: ((country: string) => string | undefined) | undefined;
    try {
      const names = new Intl.DisplayNames([language], { type: 'region' });
      named = (country) => names.of(country);
    } catch {
      // Without names, each country is its letters and code.
    }
    let collator = new Intl.Collator();
    try {
      collator = new Intl.Collator(language);
    } catch {
      // Not a language the browser can read: in the order of its own.
    }
    const rows = countries
      .map((pair) => ({ pair, label: `${named?.(pair[0]) ?? pair[0]} +${pair[1]}` }))
      .sort((a, b) => collator.compare(a.label, b.label));
    // As left, when the customer comes back to it: its country and the number typed.
    const entry = handlers.entry(question.key);
    const kept = phoneEntries.get(question);
    // Only while it's still this question's answer, not one from an earlier showing.
    const left =
      kept &&
      phoneNumber(
        kept.typed,
        countries.find(([country]) => country === kept.country),
      ) === (entry ?? '')
        ? kept
        : undefined;
    let chosen = rows.findIndex(
      ({ pair }) => pair[0] === (left?.country ?? question.defaultCountry),
    );
    const wrapper = h('div', {});
    const field = h('div', {
      ...FIELD_STYLE,
      display: 'flex',
      padding: '0',
    });
    const trigger = h(
      'button',
      {
        display: 'flex',
        'align-items': 'center',
        padding: '0 12px',
        'border-inline-end': `var(--k-edge-width,1px) solid ${EDGE_COLOR}`,
        'white-space': 'nowrap',
        cursor: 'pointer',
      },
      { 'aria-label': 'Country' },
    );
    const shown = h('span', { 'margin-inline-end': '6px' });
    trigger.append(shown);
    const input = h(
      'input',
      {
        flex: '1 1 auto',
        'min-width': '0',
        padding: '0 14px',
        font: 'inherit',
        color: 'inherit',
        background: 'transparent',
        border: '0',
        outline: 'none',
      },
      {
        type: 'tel',
        'aria-label': question.label,
        // The number, not its country, is what a problem points at.
        'data-k-field': '',
        placeholder: question.placeholder ?? '',
        autocomplete: 'tel-national',
        dir: 'ltr',
      },
    ) as HTMLInputElement;
    input.value = left?.typed ?? (typeof entry === 'string' ? entry : '');
    focusable(field);
    const update = () => {
      const pair = rows[chosen]?.pair;
      phoneEntries.set(question, { country: pair?.[0], typed: input.value });
      enter(phoneNumber(input.value, pair));
    };
    input.addEventListener('input', update);
    field.append(trigger, input);
    wrapper.append(field);
    drawList(
      {
        label: 'Country',
        names: rows.map(({ label }) => label),
        chosen,
        show(at) {
          const pair = rows[at]?.pair;
          shown.textContent = pair ? `${pair[0]} +${pair[1]}` : '+';
        },
        choose(at) {
          chosen = at;
          update();
        },
      },
      trigger,
      wrapper,
      14,
    );
    return wrapper;
  }

  /**
   * Opens a list of `names` from `trigger`, below everything in `wrapper`: rows to choose
   * with the pointer or the keys, ticked when chosen, and a search box above more than
   * 10 of them.
   */
  function drawList(
    choices: {
      label: string;
      names: string[];
      chosen: number;
      /** A row at the top that clears the choice. */
      placeholder?: string;
      /** Shows the choice on the trigger. */
      show(chosen: number): void;
      choose(chosen: number): void;
    },
    trigger: HTMLElement,
    wrapper: HTMLElement,
    chevronSize: number,
  ): void {
    const listId = `k-list-${++dropdownCount}`;
    const rows = choices.names.map((label, index) => ({ label, index }));
    if (choices.placeholder !== undefined) {
      rows.unshift({ label: choices.placeholder, index: -1 });
    }
    let chosen = choices.chosen;
    trigger.setAttribute('type', 'button');
    trigger.setAttribute('role', 'combobox');
    trigger.setAttribute('aria-haspopup', 'listbox');
    trigger.setAttribute('aria-expanded', 'false');
    trigger.setAttribute('aria-controls', listId);
    const chevron = svg('M6 9l6 6 6-6', chevronSize);
    chevron.style.flexShrink = '0';
    chevron.style.transition = 'transform .12s';
    trigger.append(chevron);
    choices.show(chosen);

    let popup: HTMLElement | undefined;
    let list: HTMLElement | undefined;
    let search: HTMLInputElement | undefined;
    /** The rows as filtered, and the one the arrow keys are on. */
    let visible = rows;
    let active = 0;
    let typed = '';
    let typedAt = 0;

    const owner = () => search ?? trigger;
    /** `follow`: the row the keys are on comes into view; under the pointer, it is. */
    const paintRows = (follow = true) => {
      list!.querySelectorAll<HTMLElement>('[role=option]').forEach((row, at) => {
        // The chosen row keeps its tint; the one the keys or pointer are on is darker.
        const on = at === active;
        row.style.backgroundColor =
          visible[at]!.index === chosen
            ? on
              ? 'var(--k-accent-16)'
              : ACCENT_SOFT_COLOR
            : on
              ? 'var(--k-text-8)'
              : '';
      });
      const row = list!.children[active] as HTMLElement | undefined;
      if (row?.id) {
        owner().setAttribute('aria-activedescendant', row.id);
        // Into view in the list only: scrollIntoView would move the page as well.
        if (!follow) {
          return;
        }
        if (row.offsetTop < list!.scrollTop) {
          list!.scrollTop = row.offsetTop;
        } else if (
          row.offsetTop + row.offsetHeight >
          list!.scrollTop + list!.clientHeight
        ) {
          list!.scrollTop = row.offsetTop + row.offsetHeight - list!.clientHeight;
        }
      } else {
        owner().removeAttribute('aria-activedescendant');
      }
    };
    const drawRows = () => {
      const needle = search?.value.trim().toLowerCase() ?? '';
      // While searching, the placeholder row isn't one of the matches.
      visible = needle
        ? rows.filter(
            ({ label, index }) => index >= 0 && label.toLowerCase().includes(needle),
          )
        : rows;
      list!.textContent = '';
      visible.forEach(({ label, index }, at) => {
        const row = h(
          'div',
          {
            display: 'flex',
            'align-items': 'center',
            'min-height': '44px',
            padding: '0 12px',
            'border-radius': '8px',
            cursor: 'pointer',
            color: index < 0 ? 'var(--k-text-65)' : '',
          },
          {
            id: `${listId}-${at}`,
            role: 'option',
            'aria-selected': String(index === chosen),
          },
        );
        const words = h('span', { flex: '1 1 auto', 'min-width': '0' });
        words.textContent = label;
        row.append(words);
        if (index === chosen) {
          const tick = svg(TICK, 18);
          tick.style.color = 'var(--k-accent)';
          tick.style.flexShrink = '0';
          tick.style.marginInlineStart = '8px';
          row.append(tick);
        }
        list!.append(row);
      });
      if (!visible.length) {
        const none = h('div', { padding: '12px', color: 'var(--k-text-65)' });
        none.textContent = 'No matches';
        list!.append(none);
      }
      active = Math.min(Math.max(active, 0), Math.max(visible.length - 1, 0));
      paintRows();
    };
    const open = () => {
      if (popup) {
        return;
      }
      // Under the field, in the flow: the message grows to hold it, or scrolls, so the
      // list is never cut off at the message's edge.
      popup = h('div', {
        'margin-top': '4px',
        padding: '4px',
        background: 'var(--k-background)',
        border: '1px solid var(--k-text-15)',
        'border-radius': px(theme.borderRadius),
        'box-shadow': SHADOWS.medium,
      });
      if (choices.names.length > 10) {
        search = h(
          'input',
          {
            ...FIELD_STYLE,
            'min-height': '40px',
            'margin-bottom': '4px',
            padding: '0 12px',
            'border-radius': '8px',
          },
          {
            type: 'text',
            role: 'combobox',
            placeholder: 'Search',
            'aria-label': 'Search',
            'aria-autocomplete': 'list',
            'aria-expanded': 'true',
            'aria-controls': listId,
            autocomplete: 'off',
          },
        ) as HTMLInputElement;
        focusable(search);
        search.addEventListener('input', () => {
          active = 0;
          drawRows();
        });
        search.addEventListener('keydown', keys);
        popup.append(search);
      }
      list = h(
        'div',
        // Positioned, so its rows' offsets are from its own top.
        { position: 'relative', 'max-height': '264px', 'overflow-y': 'auto' },
        { id: listId, role: 'listbox', 'aria-label': choices.label },
      );
      /** Which of the visible rows an event is on, or -1. */
      const rowAt = (event: Event) => {
        const row = (event.target as Element).closest('[role=option]');
        return row ? [...row.parentElement!.children].indexOf(row) : -1;
      };
      list.addEventListener('pointermove', (event) => {
        const at = rowAt(event);
        if (at >= 0 && at !== active) {
          active = at;
          paintRows(false);
        }
      });
      // Not a blur first: the choice is made while focus stays where it is.
      list.addEventListener('mousedown', (event) => event.preventDefault());
      list.addEventListener('click', (event) => {
        const at = rowAt(event);
        if (at >= 0) {
          choose(at);
        }
      });
      popup.append(list);
      wrapper.append(popup);
      trigger.setAttribute('aria-expanded', 'true');
      chevron.style.transform = 'rotate(180deg)';
      // drawRows lists them all, as the search is empty, and keeps this in range.
      active = rows.findIndex(({ index }) => index === chosen);
      drawRows();
      search?.focus();
      // Into view where the message scrolls, never moving the page itself.
      for (let box = wrapper.parentElement; box; box = box.parentElement) {
        if (/auto|scroll/.test(getComputedStyle(box).overflowY)) {
          const below =
            popup.getBoundingClientRect().bottom - box.getBoundingClientRect().bottom;
          if (below > 0) {
            box.scrollTop += below + 8;
          }
          break;
        }
      }
    };
    const close = (refocus: boolean) => {
      const gone = popup;
      if (!gone) {
        return;
      }
      // Cleared first: removing a focused search box blurs it, which closes again.
      popup = list = search = undefined;
      gone.remove();
      trigger.setAttribute('aria-expanded', 'false');
      trigger.removeAttribute('aria-activedescendant');
      chevron.style.transform = '';
      if (refocus) {
        trigger.focus();
      }
    };
    function choose(at: number): void {
      const row = visible[at];
      // Closed first: choosing may go to the next step, which takes the focus.
      close(true);
      if (row) {
        chosen = row.index;
        choices.show(chosen);
        choices.choose(chosen);
      }
    }
    function keys(event: KeyboardEvent): void {
      const { key } = event;
      if (!popup) {
        if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(key)) {
          event.preventDefault();
          open();
        }
        return;
      }
      const last = visible.length - 1;
      const moves: Record<string, number> = {
        ArrowDown: Math.min(active + 1, last),
        ArrowUp: Math.max(active - 1, 0),
        Home: 0,
        End: last,
        PageDown: Math.min(active + 8, last),
        PageUp: Math.max(active - 8, 0),
      };
      if (key in moves) {
        event.preventDefault();
        active = moves[key]!;
        paintRows();
      } else if (key === 'Enter' || (key === ' ' && !search)) {
        event.preventDefault();
        choose(active);
      } else if (key === 'Escape') {
        // Closes the list, not the message.
        event.preventDefault();
        event.stopPropagation();
        close(true);
      } else if (key === 'Tab') {
        // Back on the list's button first, for Tab to go on from: the search box goes.
        close(!!search);
      } else if (!search && key.length === 1) {
        // Typing jumps to the first option that starts with what was typed.
        typed = (Date.now() - typedAt < 700 ? typed : '') + key.toLowerCase();
        typedAt = Date.now();
        const at = visible.findIndex(
          ({ label, index }) => index >= 0 && label.toLowerCase().startsWith(typed),
        );
        if (at >= 0) {
          active = at;
          paintRows();
        }
      }
    }
    trigger.addEventListener('keydown', keys);
    trigger.addEventListener('click', () => (popup ? close(true) : open()));
    // Safari doesn't focus a clicked button: the search box would lose its focus, which
    // closes the list, and the click would open it again.
    trigger.addEventListener('mousedown', (event) => {
      if (popup) {
        event.preventDefault();
      }
    });
    // Focus leaving the field and its list closes the list.
    wrapper.addEventListener('focusout', (event) => {
      if (!wrapper.contains(event.relatedTarget as Node | null)) {
        close(false);
      }
    });
  }

  /** Options drawn as a list, chips, stars or a scale (clauses 6.8 and 8.4). */
  function drawChoices(
    question: Extract<Question, { type: 'choicePicker' }>,
    enter: (entry: Entry) => void,
  ): HTMLElement {
    const { displayStyle: style, multiple, maxSelections } = question;
    const chips = style === 'chips';
    // Faces from unhappy to happy, 3 or 5 of them (correction 16).
    const faces =
      style === 'emoji' && (question.options.length === 3 ? FACES_3 : FACES_5);
    const scaled = style === 'scale';
    const group = h(
      'div',
      {
        display: scaled ? 'grid' : 'flex',
        'flex-direction': style === 'list' ? 'column' : 'row',
        'flex-wrap': chips ? 'wrap' : undefined,
        // Space between wrapped chips: flexbox gap needs Chrome 84; grid gap doesn't.
        margin: chips ? '-4px' : undefined,
        'border-radius': px(theme.borderRadius),
        // An option's edge goes over its neighbours', never over the close button.
        isolation: 'isolate',
      },
      { role: multiple ? 'group' : 'radiogroup', 'aria-label': question.label },
    );
    const entry = handlers.entry(question.key);
    // Only what it still offers, as `outcomeOf` counts them.
    let selected = question.options
      .map(({ value }) => value)
      .filter((value) => Array.isArray(entry) && entry.includes(value));
    /** The star under the pointer: the stars up to it show a preview. */
    let previewed = -1;
    const hovered = question.options.map(() => false);
    /** The one option Tab stops at, where only one can be chosen. */
    let tabStop = 0;
    const buttons = question.options.map(({ value, label, detail }, index) => {
      const button = h(
        'button',
        faces || style === 'stars'
          ? {
              width: '48px',
              height: '48px',
              display: 'flex',
              'align-items': 'center',
              'justify-content': 'center',
              'border-radius': '10px',
              ...(faces && {
                'margin-inline-end': '8px',
                'font-size': '28px',
                'line-height': '1',
                transition: 'background-color .12s, border-color .12s, opacity .12s',
              }),
            }
          : {
              display: 'flex',
              'align-items': 'center',
              'justify-content': style === 'list' ? 'flex-start' : 'center',
              'min-height': chips ? '44px' : '48px',
              'min-width': scaled ? '0' : '44px',
              padding: style === 'list' ? '12px 16px' : scaled ? '0' : '0 16px',
              'margin-top': style === 'list' && index > 0 ? '8px' : undefined,
              margin: chips ? '4px' : undefined,
              'font-size': `${theme.baseFontSize}px`,
              'line-height': '1.4',
              'text-align': 'start',
              'border-radius': chips ? '999px' : px(theme.borderRadius),
              transition: 'background-color .12s, border-color .12s, color .12s',
            },
        { type: 'button', role: multiple ? 'checkbox' : 'radio' },
      );
      if (faces) {
        button.setAttribute('aria-label', label);
        const face = h('span', {}, { 'aria-hidden': 'true' });
        face.textContent = faces[index]!;
        button.append(face);
      } else if (style === 'stars') {
        button.setAttribute('aria-label', label);
        button.append(star());
      } else if (style === 'list') {
        // A radio circle or a tick box at the start, as the role says.
        const mark = h('span', {
          display: 'flex',
          'align-items': 'center',
          'justify-content': 'center',
          width: '22px',
          height: '22px',
          'flex-shrink': '0',
          'margin-inline-end': '12px',
          'border-radius': multiple ? px(Math.min(theme.borderRadius, 6)) : '50%',
        });
        const dot = multiple
          ? svg(TICK, 16, 2.5)
          : h('span', { width: '10px', height: '10px', 'border-radius': '50%' });
        // As styles: not every browser reads a variable in an SVG attribute.
        if (multiple) {
          dot.style.stroke = 'var(--k-buttonText)';
        } else {
          dot.style.background = 'var(--k-buttonText)';
        }
        mark.append(dot);
        const text = h('span', { flex: '1 1 auto' });
        text.textContent = label;
        button.append(mark, text);
        // At the option's end, such as a price (correction 20).
        if (detail) {
          const end = h('span', { 'margin-inline-start': '12px', 'text-align': 'end' });
          end.textContent = detail;
          button.append(end);
        }
      } else if (chips) {
        // A chosen chip shows a tick as well as its colour (WCAG 1.4.1).
        const tick = svg(TICK, 16);
        tick.style.flexShrink = '0';
        tick.style.marginInlineEnd = '6px';
        const text = h('span', {});
        text.textContent = label;
        button.append(tick, text);
      } else {
        button.textContent = label;
      }
      button.addEventListener('click', () => {
        if (button.getAttribute('aria-disabled') === 'true') {
          return;
        }
        if (!multiple) {
          // Choosing the chosen option again leaves it chosen.
          selected = [value];
        } else if (selected.includes(value)) {
          selected = selected.filter((other) => other !== value);
        } else {
          selected = [...selected, value];
        }
        update();
        enter(selected);
      });
      interactive(button, ({ hover }) => {
        if (style === 'stars') {
          previewed = hover ? index : previewed === index ? -1 : previewed;
          update();
        } else {
          hovered[index] = hover;
          paintOption(index);
        }
      });
      return button;
    });

    /**
     * An option's colours (clause 8.4): a list option chosen is tinted with an accent
     * edge, a chip or a cell filled; under the pointer, a faint tint and a text edge.
     */
    function paintOption(index: number): void {
      const button = buttons[index]!;
      const isSelected = selected.includes(question.options[index]!.value);
      const blocked = button.getAttribute('aria-disabled') === 'true';
      const hover = hovered[index] && !blocked;
      if (faces) {
        // The chosen face on a soft tint with an accent edge; once one is chosen, the
        // others fade back, but not out of reach.
        button.style.background = isSelected
          ? ACCENT_SOFT_COLOR
          : hover
            ? 'var(--k-text-4)'
            : 'transparent';
        button.style.border = `1px solid ${isSelected ? 'var(--k-accent)' : 'transparent'}`;
        button.style.opacity = selected.length && !isSelected && !hover ? '.5' : '';
        return;
      }
      const filled = isSelected && style !== 'list';
      button.style.background = filled
        ? 'var(--k-accent)'
        : isSelected
          ? ACCENT_SOFT_COLOR
          : hover
            ? 'var(--k-text-4)'
            : 'transparent';
      button.style.color = filled ? 'var(--k-buttonText)' : 'var(--k-text)';
      // An option's edge stays as it is when its question has a problem: only a list
      // option's mark shows it.
      button.style.border = `1px solid ${
        isSelected ? 'var(--k-accent)' : hover ? 'var(--k-text)' : BORDER_COLOR
      }`;
      // Its edge over its neighbours', where a scale's cells are joined.
      button.style.zIndex = isSelected || hover ? '1' : '';
      if (chips) {
        (button.firstElementChild as SVGElement).style.display = isSelected ? '' : 'none';
      }
      // The mark inside a list row: hollow until chosen.
      const mark = style === 'list' ? (button.firstElementChild as HTMLElement) : null;
      if (mark) {
        mark.style.background = isSelected ? 'var(--k-accent)' : 'transparent';
        mark.style.border = isSelected
          ? '1px solid var(--k-accent)'
          : `var(--k-edge-width,1.5px) solid ${EDGE_COLOR}`;
        // Not `visible`, which would show it through a message that's hidden.
        (mark.firstElementChild as HTMLElement | SVGElement).style.visibility = isSelected
          ? ''
          : 'hidden';
      }
    }

    function update(): void {
      const full = multiple && selected.length >= maxSelections;
      const chosen = question.options.findIndex(({ value }) => value === selected[0]);
      tabStop = chosen >= 0 ? chosen : tabStop;
      question.options.forEach(({ value }, index) => {
        const button = buttons[index]!;
        button.tabIndex = multiple || index === tabStop ? 0 : -1;
        const isSelected = selected.includes(value);
        button.setAttribute('aria-checked', String(isSelected));
        // Once the most are chosen, the others wait until one is cleared.
        const disabled = full && !isSelected;
        button.style.opacity = disabled ? '.45' : '';
        if (disabled) {
          button.setAttribute('aria-disabled', 'true');
        } else {
          button.removeAttribute('aria-disabled');
        }
        if (style === 'stars') {
          // Filled up to the one chosen; under the pointer, a lighter preview up to it.
          const preview = previewed >= 0 && index <= previewed && index > chosen;
          const lit = index <= chosen;
          const shape = (button.firstElementChild as SVGElement).style;
          shape.fill = lit ? 'var(--k-accent)' : preview ? 'var(--k-accent-35)' : 'none';
          shape.stroke = lit || preview ? 'var(--k-accent)' : EDGE_COLOR;
        } else {
          paintOption(index);
        }
      });
    }
    update();
    // Arrow keys move between options of which one is chosen, choosing as they go, unless
    // that would send the answer.
    group.addEventListener('keydown', (event) => {
      const across = direction === 'rtl' ? -1 : 1;
      const step = { ArrowDown: 1, ArrowUp: -1, ArrowRight: across, ArrowLeft: -across }[
        event.key
      ];
      const from = buttons.indexOf(event.target as HTMLElement);
      if (multiple || !step || from < 0) {
        return;
      }
      event.preventDefault();
      tabStop = (from + step + buttons.length) % buttons.length;
      buttons[tabStop]!.focus();
      if (question.submitOnChoose) {
        update();
      } else {
        buttons[tabStop]!.click();
      }
    });
    group.append(...buttons);
    if (!scaled) {
      return group;
    }
    balance(group, buttons);
    if (!question.minLabel && !question.maxLabel) {
      return group;
    }
    // The ends' words under the cells, read before the group.
    const ends = h('div', {
      display: 'flex',
      'justify-content': 'space-between',
      'margin-top': '6px',
      'font-size': scale(14),
      'line-height': '1.43',
      color: 'var(--k-mutedText,var(--k-text))',
    });
    const [low, high] = [question.minLabel, question.maxLabel].map((words, index) => {
      const end = h('span', { 'text-align': index ? 'end' : 'start' });
      end.textContent = words ?? '';
      end.id = `k-${index ? 'max' : 'min'}-${question.key}`;
      return end;
    });
    ends.append(low!, high!);
    group.setAttribute('aria-describedby', `${low!.id} ${high!.id}`);
    const scaleWithEnds = h('div', { display: 'flex', 'flex-direction': 'column' });
    scaleWithEnds.append(group, ends);
    return scaleWithEnds;
  }

  /**
   * Lays out a scale's options in one row (correction 24): apart where each can be 32
   * wide, otherwise joined, down to 24. Narrower still, in as few rows as fit, spread
   * evenly: never 10 and a lone 11th.
   */
  function balance(group: HTMLElement, cells: HTMLElement[]): void {
    const count = cells.length;
    const radius = px(theme.borderRadius)!;
    const lay = (width: number) => {
      const fit = Math.max(1, Math.floor((width + 4) / 36));
      const joined = count > fit && width / count >= 24;
      const columns = joined ? count : Math.ceil(count / Math.ceil(count / fit));
      group.style.gridTemplateColumns = `repeat(${columns}, minmax(0, 1fr))`;
      group.style.gridGap = joined ? '0' : '4px';
      cells.forEach(({ style }, index) => {
        // Joined cells share an edge, and only the ends of their row are round.
        style.marginInlineStart = joined && index ? '-1px' : '';
        const [left, right] = [index === 0, index === count - 1].map((end) =>
          joined && !end ? '0' : radius,
        );
        style.borderRadius =
          direction === 'rtl'
            ? `${right} ${left} ${left} ${right}`
            : `${left} ${right} ${right} ${left}`;
      });
    };
    lay(352);
    onWidthChange(group, lay, stops);
  }

  /** A box the customer ticks, with its label beside it (clause 6.12). */
  function drawCheckbox(
    question: Extract<Question, { type: 'checkbox' }>,
    enter: (entry: Entry) => void,
  ): HTMLElement {
    let ticked = handlers.entry(question.key) === true;
    const row = h('div', {
      display: 'flex',
      // A long consent starts level with the box.
      'align-items': 'flex-start',
      'min-height': '44px',
      'padding-top': '10px',
      'padding-bottom': '10px',
      cursor: 'pointer',
    });
    const box = h('span', {
      display: 'flex',
      'align-items': 'center',
      'justify-content': 'center',
      width: '24px',
      height: '24px',
      'flex-shrink': '0',
      'border-radius': px(Math.min(theme.borderRadius, 6)),
    });
    const tick = svg(TICK, 24, 2.5);
    tick.style.stroke = 'var(--k-buttonText)';
    box.append(tick);
    const label = h('span', {
      'margin-inline-start': '12px',
      'font-size': scale(16),
      'line-height': '1.5',
    });
    // With links, such as to a privacy policy, the box alone is the checkbox, named by
    // the plain words: a screen reader reads nothing inside a checkbox as a link.
    const { spans } = question;
    const control = spans ? box : row;
    control.setAttribute('role', 'checkbox');
    control.setAttribute('tabindex', '0');
    if (spans) {
      control.setAttribute('aria-label', question.label);
      label.append(...spans.map((span) => drawSpan(span, question.id)));
    } else {
      label.textContent = question.label;
    }
    row.append(box, label);
    const update = () => {
      control.setAttribute('aria-checked', String(ticked));
      box.style.background = ticked ? 'var(--k-accent)' : 'none';
      box.style.border = ticked
        ? '1px solid var(--k-accent)'
        : `var(--k-edge-width,1.5px) solid ${EDGE_COLOR}`;
      tick.style.visibility = ticked ? '' : 'hidden';
    };
    update();
    const toggle = () => {
      ticked = !ticked;
      update();
      enter(ticked);
    };
    interactive(row, ({ hover }) => {
      if (!ticked) {
        box.style.borderColor = hover ? 'var(--k-accent)' : EDGE_COLOR;
      }
    });
    if (spans) {
      interactive(box);
    }
    row.addEventListener('click', (event) => {
      if (!(event.target as Element).closest('a')) {
        toggle();
      }
    });
    control.addEventListener('keydown', (event) => {
      if (event.key === ' ') {
        event.preventDefault();
        toggle();
      }
    });
    return row;
  }
}
