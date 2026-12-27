import { h } from './dom.js';

/** What can take focus in a message or the inbox. */
export const FOCUSABLE =
  'button,a[href],input,select,textarea,iframe,video[controls],[tabindex="0"]';

/** The controls Tab stops at in `root` now, in order: not those hidden or passed over. */
function tabStops(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
    (element) =>
      element.tabIndex >= 0 &&
      !element.matches(':disabled') &&
      element.getClientRects().length > 0 &&
      getComputedStyle(element).visibility === 'visible',
  );
}

/** Keeps Tab inside `root`, whose focused element is `current`: past the end, it wraps. */
export function trapTab(
  event: KeyboardEvent,
  root: HTMLElement,
  current: Element | null,
): void {
  if (event.key !== 'Tab') {
    return;
  }
  const stops = tabStops(root);
  if (event.shiftKey) {
    stops.reverse();
  }
  // On what Tab doesn't stop at, such as the heading focused as a message opens: from
  // there, the browser would go on to the page once no stop follows it.
  const way = event.shiftKey
    ? Node.DOCUMENT_POSITION_PRECEDING
    : Node.DOCUMENT_POSITION_FOLLOWING;
  const within = current && current !== root;
  if (within && stops.some((stop) => current.compareDocumentPosition(stop) & way)) {
    return;
  }
  event.preventDefault();
  stops[0]?.focus();
}

/**
 * Catches the focus as it leaves `root` from inside a frame, whose Tab key isn't heard
 * here, and takes it to the first control, or the `last`. For just outside `root`.
 */
export function focusGuard(root: HTMLElement, last: boolean): HTMLElement {
  const guard = h(
    'div',
    { position: 'fixed', outline: 'none' },
    { tabindex: '0', 'aria-hidden': 'true' },
  );
  guard.addEventListener('focus', () => {
    const stops = tabStops(root);
    (stops[last ? stops.length - 1 : 0] ?? root).focus();
  });
  return guard;
}

/** Focuses `element` without moving the page. */
export function focusWithoutScrolling(element: HTMLElement): void {
  const { scrollX, scrollY } = window;
  element.focus({ preventScroll: true });
  // Safari 14 moves it all the same.
  if (window.scrollX !== scrollX || window.scrollY !== scrollY) {
    scrollTo(scrollX, scrollY);
  }
}

/**
 * A key that only composes a word, as in Japanese: its Enter accepts the word, and its
 * Escape cancels it. Safari marks the last one with 229 alone.
 */
export const isComposing = (event: KeyboardEvent): boolean =>
  event.isComposing || event.keyCode === 229;
