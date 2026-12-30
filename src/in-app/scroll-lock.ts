/** Messages holding the page still: one may open while the last is still closing. */
let locks = 0;
let restore: (() => void) | undefined;

/**
 * Keeps the page behind a modal from scrolling, where it is. Returns what lets it go,
 * which puts back the site's own styles.
 */
export function lockScroll(): () => void {
  if (!locks++) {
    const { documentElement: root, body } = document;
    // The browser scrolls the page by the body's overflow unless the root sets its own:
    // the other one would make the body a scrolling box and lose the page's place.
    const element = getComputedStyle(root).overflowY === 'visible' ? body : root;
    // One by one: `overflow` reads empty when a site sets only one of the two.
    const { overflowX, overflowY, paddingRight } = element.style;
    // Where the scrollbar takes up room, the page would widen without it.
    const bar = innerWidth - root.clientWidth;
    if (bar > 0) {
      const padding = parseFloat(getComputedStyle(element).paddingRight) || 0;
      element.style.paddingRight = `${padding + bar}px`;
    }
    element.style.overflowX = element.style.overflowY = 'hidden';
    restore = () => {
      element.style.overflowX = overflowX;
      element.style.overflowY = overflowY;
      element.style.paddingRight = paddingRight;
    };
  }
  let held = true;
  return () => {
    if (held) {
      held = false;
      if (!--locks) {
        restore?.();
        restore = undefined;
      }
    }
  };
}
