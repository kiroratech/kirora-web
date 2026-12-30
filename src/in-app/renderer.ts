// Draws a delivery in its display mode (Message Format clause 5) in a closed shadow root, so the
// page's styles and the message's can't reach each other (clause 14.8).

import {
  drawComponents,
  type ComponentHandlers,
  type DrawnComponents,
} from './components.js';
import {
  prefersReducedMotion,
  REDUCED_MOTION_MS,
  color,
  colorVariables,
  contrast,
  gradientColorAt,
  COVER_STYLE,
  CROSS,
  effectStyle,
  ENTER_EASING,
  fill,
  font,
  h,
  VISUALLY_HIDDEN,
  isNarrow,
  px,
  SHADOWS,
  svg,
  tintOnInteraction,
  TRANSITION_MS,
} from './dom.js';
import {
  FOCUSABLE,
  focusGuard,
  focusWithoutScrolling,
  isComposing,
  trapTab,
} from './focus.js';
import { lockScroll } from './scroll-lock.js';
import { isPageHidden } from '../utils/page-hidden.js';
import { anchorOf, type Component, type Delivery, type Gradient } from './delivery.js';

export type RenderHandlers = ComponentHandlers & {
  /** The customer closed the message: the close control, Escape, or a tap outside. */
  close(outside: boolean): void;
  /** Whether the step takes taps yet: not while it has only just come in. */
  ready(): boolean;
  /** The message can be seen now, its html documents loaded. */
  shown(): void;
  /** It has only just opened: taps that would close it do nothing (correction 26). */
  isOpening(): boolean;
  /** The pointer or focus went into the message (`true`), or left it: for autoDismiss. */
  hold(inside: boolean): void;
  /** At least half of the message came into view (`true`), or left it (clause 15.2). */
  inView(inView: boolean): void;
  /** An html document of the first step didn't load in time: nothing was shown (17.4). */
  htmlFailed(): void;
};

/** A message on screen. */
type DrawnMessage = {
  /** Draws another of its steps; `back` when returning to an earlier one (clause 12.1). */
  showStep(stepId: string, back: boolean): void;
  /** Shows what blocks the current step, and moves focus to the first (clause 10.2). */
  showProblems(problems: { key: string; message: string }[]): void;
  /** Takes it away, with its closing transition, and gives focus back. */
  remove(): void;
};

/** How far a message slides in from the edge it sits on. */
const SLIDE_PX = 40;
const FADE: Keyframe[] = [{ opacity: 0 }, { opacity: 1 }];
/** Entering's path in reverse. */
const CLOSE_EASING = 'cubic-bezier(.4,0,1,1)';
const STEP: KeyframeAnimationOptions = {
  duration: TRANSITION_MS,
  easing: 'cubic-bezier(.4,0,.2,1)',
};
/** The tooltip's arrow: a square this wide, turned on its corner. */
const ARROW_PX = 14;

/**
 * Draws `delivery` from step `firstStep` (its first when absent), as a modal, fullscreen
 * or banner message (clause 5). Nothing the delivery holds is read as markup: text is
 * set as text.
 */
export function drawMessage(
  delivery: Delivery,
  handlers: RenderHandlers,
  firstStep = delivery.steps[0]!.id,
): DrawnMessage {
  const { theme, display } = delivery;
  const { mode } = display;
  const banner = mode === 'banner';
  const inline = mode === 'inline';
  const tooltip = mode === 'tooltip';
  // A modal or fullscreen message holds the page until it closes; the others leave it.
  const interrupting = mode === 'modal' || mode === 'fullscreen';
  // The close control: a column beside a banner's content, none on a tooltip (5.1, 5.4).
  const sideClose = banner || display.dismissible;
  const closable = !tooltip && (!inline || display.dismissible);
  const anchor = anchorOf(delivery, firstStep) ?? undefined;
  // Up to 640 wide, a fullscreen message fills the viewport, and a corner banner is a
  // top or bottom one; wider, fullscreen is a modal up to 640 wide (clause 5.3).
  const narrow = isNarrow();
  const filling = mode === 'fullscreen' && narrow;
  const position =
    banner && narrow
      ? display.position.startsWith('top')
        ? 'top'
        : 'bottom'
      : display.position;
  const vertical = position.startsWith('top')
    ? 'flex-start'
    : position.startsWith('bottom')
      ? 'flex-end'
      : 'center';
  const horizontal = position.endsWith('Start')
    ? 'flex-start'
    : position.endsWith('End')
      ? 'flex-end'
      : 'center';
  const gap = banner ? 12 : filling ? 0 : 24;

  // Nothing the page sets on the host, or that its text would pass down, reaches the
  // message. An inline message is part of the page, in its placement.
  const host = h(
    'div',
    inline
      ? { all: 'initial', display: 'block' }
      : {
          all: 'initial',
          position: 'fixed',
          ...COVER_STYLE,
          'z-index': '2147483647',
          // A banner or tooltip leaves the rest of the page to be used.
          'pointer-events': interrupting ? undefined : 'none',
        },
  );
  const shadow = host.attachShadow({ mode: 'closed' });

  const backdrop = h(
    'div',
    {
      ...(inline
        ? {}
        : {
            position: 'fixed',
            ...COVER_STYLE,
            display: 'flex',
            'justify-content': horizontal,
            'align-items': vertical,
            padding: `${gap}px`,
          }),
      // Behind a modal, the page is covered with black at 50% unless it says (clause 5.3).
      background: interrupting ? (display.overlay ?? 'rgba(0,0,0,.5)') : undefined,
      'font-family': font(theme.fontFamily),
      color: 'var(--k-text)',
    },
    // Start and end follow the message's direction.
    { dir: delivery.direction },
  );
  // Its margin inside the safe area (clause 5.1); a browser without env() keeps the
  // plain padding.
  if (!inline) {
    backdrop.style.setProperty(
      'padding',
      ['top', 'right', 'bottom', 'left']
        .map((side) => `calc(${gap}px + env(safe-area-inset-${side}, 0px))`)
        .join(' '),
    );
  }
  shadow.append(backdrop);

  // Each theme colour as a variable for the current mode, changed with it (clause 8.2).
  const { colorMode } = handlers;
  const useMode = () => {
    for (const [name, value] of colorVariables(theme, colorMode.isDark())) {
      backdrop.style.setProperty(name, value);
    }
    // The browser draws its own controls, such as a dropdown's list, to match.
    backdrop.style.setProperty('color-scheme', colorMode.isDark() ? 'dark' : 'light');
  };
  useMode();

  // Where the customer asks for less motion, slide and scale become a quick fade, and
  // steps change with none (clause 12.2).
  const reducedMotion = prefersReducedMotion();
  const appear: KeyframeAnimationOptions = {
    duration: reducedMotion ? REDUCED_MOTION_MS : TRANSITION_MS,
    easing: ENTER_EASING,
  };
  const disappear: KeyframeAnimationOptions = {
    duration: appear.duration,
    easing: CLOSE_EASING,
    fill: 'forwards',
  };

  const modal = h(
    'div',
    {
      display: 'flex',
      // The close control's row is above the content, or its column beside (clause 5.7).
      'flex-direction': sideClose ? 'row-reverse' : 'column',
      width: tooltip ? 'max-content' : '100%',
      height: filling ? '100%' : undefined,
      'min-width': '0',
      // Sizes by mode (clause 5.3); a corner banner is up to 400 wide.
      'max-width': banner
        ? horizontal === 'center'
          ? '600px'
          : '400px'
        : tooltip
          ? '280px'
          : filling || inline
            ? undefined
            : mode === 'fullscreen'
              ? '640px'
              : `${display.maxWidth ?? 400}px`,
      // Focused on opening only to move focus inside; its buttons show their own focus.
      outline: 'none',
      // A modal up to 85% of the screen's height, whatever the margins.
      'max-height': inline
        ? undefined
        : banner || tooltip
          ? '40%'
          : mode === 'fullscreen'
            ? '100%'
            : '85vh',
      overflow: 'hidden',
      'pointer-events': 'auto',
      position: tooltip ? 'fixed' : 'relative',
    },
    interrupting
      ? { role: 'dialog', 'aria-modal': 'true', tabindex: '-1', lang: delivery.language }
      : { role: tooltip ? 'dialog' : 'region', lang: delivery.language },
  );
  backdrop.append(modal);
  // Lifted off the page by the large shadow; in dark mode, where a shadow hardly shows,
  // a deeper one and a faint edge. Inline is part of the page, and a filling message
  // has no edges.
  const lift = () => {
    // A tooltip's shadow follows the outline of its body and arrow together (the
    // dashboard's look): one drop-shadow on what holds both, none on the body.
    if (tooltip) {
      backdrop.style.filter = colorMode.isDark()
        ? 'drop-shadow(0 12px 16px rgba(0,0,0,.45))'
        : 'drop-shadow(0 12px 16px rgba(10,14,24,.18)) drop-shadow(0 2px 3px rgba(10,14,24,.08))';
      return;
    }
    modal.style.boxShadow =
      inline || filling
        ? ''
        : colorMode.isDark()
          ? '0 12px 32px rgba(0,0,0,.5),0 0 0 1px var(--k-text-8)'
          : SHADOWS.large;
  };
  lift();

  // Inside the message's edge: 4 from a modal's, banner's or inline card's corner, 8 from
  // a screen-filling message's. A modal's or fullscreen one's is over the content, with no
  // row of its own (correction 24).
  const inset = filling ? 8 : 4;
  const over = interrupting && closable;
  const bar = h('div', {
    display: closable ? 'flex' : 'none',
    'flex-direction': sideClose ? 'column' : 'row',
    'justify-content': sideClose ? 'flex-start' : 'flex-end',
    'flex-shrink': '0',
    padding: sideClose ? '4px' : `${inset}px ${inset}px 0`,
    ...(over && {
      position: 'absolute',
      top: '0',
      [delivery.direction === 'rtl' ? 'left' : 'right']: '0',
      'z-index': '1',
    }),
  });
  // A 44 square to tap, tinted under the pointer (clause 5.7). Its name is English
  // while the SDK has no words of the message's language, and says so.
  const close = h(
    'button',
    {
      width: '44px',
      height: '44px',
      display: 'flex',
      'align-items': 'center',
      'justify-content': 'center',
      'border-radius': '10px',
      transition: 'background-color .12s',
    },
    {
      type: 'button',
      'aria-label': 'Close',
      ...(!/^en\b/i.test(delivery.language) && { lang: 'en' }),
    },
  );
  const cross = svg(CROSS);
  close.append(cross);
  // Behind the cross, so it stands out from a picture or words scrolled under it.
  const disc = h('span', {
    position: 'absolute',
    top: `${inset + 6}px`,
    [delivery.direction === 'rtl' ? 'left' : 'right']: `${inset + 6}px`,
    width: '32px',
    height: '32px',
    'border-radius': '50%',
    opacity: '.85',
    'z-index': '-1',
  });
  if (over) {
    bar.append(disc);
    // A message of one short line is still tall enough for it.
    modal.style.minHeight = `${44 + 2 * inset}px`;
  }
  tintOnInteraction(close, 'grey', '');
  /** A tap that closes it, unless it was meant for what was on screen before. */
  const closeByTap = (outside: boolean) => {
    if (!handlers.isOpening()) {
      handlers.close(outside);
    }
  };
  close.addEventListener('click', () => closeByTap(false));
  bar.append(close);

  const content = h(
    'div',
    {
      overflow: 'auto',
      // At its end, the page behind a modal doesn't scroll on.
      'overscroll-behavior': interrupting ? 'contain' : undefined,
      display: 'flex',
      'flex-direction': 'column',
      flex: '1 1 auto',
      'min-width': '0',
      'min-height': '0',
      outline: 'none',
    },
    { tabindex: '-1' },
  );
  // The step's last buttons, pinned below the content when it scrolls.
  const footer = h('div', { 'flex-shrink': '0' });
  // Beside a banner's close column, the content and its footer stack.
  const body = h('div', {
    display: 'flex',
    'flex-direction': 'column',
    flex: '1 1 auto',
    'min-width': '0',
    'min-height': '0',
  });
  body.append(content, footer);
  modal.append(bar, body);
  // While there's more below, the content's last 40 fade into the message's colour.
  const scrollFade = h('div', {
    position: 'sticky',
    bottom: '0',
    height: '40px',
    'margin-top': '-40px',
    'flex-shrink': '0',
    'pointer-events': 'none',
  });
  const showScrollFade = () => {
    const more = content.scrollTop + content.clientHeight < content.scrollHeight - 1;
    if (more && pinnable.length) {
      pinButtons();
    }
    scrollFade.style.display = more ? '' : 'none';
    if (banner && closable) {
      // Swiped any way, unless its words scroll: then up and down are theirs. On both, as
      // the browser reads it no further out than the nearest box that scrolls.
      const scrolls = content.scrollHeight > content.clientHeight + 1;
      modal.style.touchAction = content.style.touchAction = scrolls ? 'pan-y' : 'none';
    }
  };
  /** The step's last buttons, to keep in view should its words scroll. */
  let pinnable: HTMLElement[] = [];
  /**
   * The step is taller than the message: its last buttons move below the scrolling
   * words, with its side and bottom padding and a faint rule above (the board's look;
   * the format has no footer).
   */
  function pinButtons(): void {
    // Never more than a third of the message: taller buttons scroll with the words.
    const height = pinnable.reduce((sum, button) => sum + button.offsetHeight, 0);
    if (height > modal.clientHeight / 3) {
      pinnable = [];
      return;
    }
    const column = pinnable[0]!.parentElement!;
    const { paddingLeft, paddingRight, paddingBottom, alignItems } =
      getComputedStyle(column);
    footer.style.cssText = `flex-shrink:0;display:flex;flex-direction:column;align-items:${alignItems};padding:12px ${paddingRight} ${paddingBottom} ${paddingLeft};border-top:1px solid var(--k-divider,var(--k-text-15))`;
    pinnable[0]!.style.marginTop = '';
    // Moving a focused button takes its focus, and Escape and Tab with it.
    const focused = shadow.activeElement as HTMLElement | null;
    footer.append(...pinnable);
    if (focused && footer.contains(focused)) {
      focusWithoutScrolling(focused);
    }
    pinnable = [];
  }
  content.addEventListener('scroll', showScrollFade, { passive: true });
  const resized =
    typeof ResizeObserver === 'function'
      ? new ResizeObserver(() => {
          showScrollFade();
          // A gradient's colour behind the close symbol depends on the message's size.
          paintClose();
        })
      : undefined;
  resized?.observe(content);
  resized?.observe(modal);
  /** The current step as drawn. */
  let current: DrawnComponents | undefined;
  /** The fill, border and corners of the current step's root, drawn on the message. */
  let stepBox: Box = {};
  drawStep(delivery.steps.find(({ id }) => id === firstStep) ?? delivery.steps[0]!);
  // Colours, shadow and close symbol follow a change of mode while it's open.
  const modeChanged = () => {
    useMode();
    lift();
    paintClose();
  };
  const stopFollowingMode = colorMode.follow(modeChanged);

  if (display.dismissOnOutsideTap) {
    backdrop.addEventListener('click', (event) => {
      if (event.target === backdrop) {
        closeByTap(true);
      }
    });
  }
  // Escape closes a message that can be closed, while the focus is inside it; Tab stays
  // inside a modal or fullscreen one (clause 16).
  backdrop.addEventListener('keydown', (event) => {
    if (isComposing(event)) {
      return;
    }
    if (event.key === 'Escape' && (interrupting || closable)) {
      event.stopPropagation();
      handlers.close(false);
      return;
    }
    if (interrupting) {
      trapTab(event, modal, shadow.activeElement);
    }
  });
  if (interrupting) {
    backdrop.prepend(focusGuard(modal, true));
    backdrop.append(focusGuard(modal, false));
    // A click beside the message leaves the focus where it is, inside.
    backdrop.addEventListener('mousedown', (event) => {
      if (event.target === backdrop) {
        event.preventDefault();
      }
    });
  }
  // Taps on a step that has only just come in, meant for the one before, do nothing; nor
  // do those on one leaving (clause 14.8).
  body.addEventListener(
    'click',
    (event) => {
      if (!handlers.ready()) {
        event.stopPropagation();
        event.preventDefault();
      }
    },
    true,
  );

  // autoDismiss waits while the pointer or the focus is inside (clause 5.2).
  let pointerInside = false;
  let focusInside = false;
  const held = () => handlers.hold(pointerInside || focusInside);
  modal.addEventListener('pointerenter', () => {
    pointerInside = true;
    held();
  });
  modal.addEventListener('pointerleave', () => {
    pointerInside = false;
    held();
  });
  // Only on a control: the message itself, or a step's heading, takes focus as it
  // appears, and focus never leaves a modal.
  const onControl = (target: EventTarget | null) =>
    target instanceof Element && target.matches(FOCUSABLE);
  modal.addEventListener('focusin', (event) => {
    focusInside = onControl(event.target);
    held();
  });
  modal.addEventListener('focusout', (event) => {
    focusInside = onControl(event.relatedTarget);
    held();
  });

  /** What had focus as the message came into view, to give it back. */
  let previousFocus: HTMLElement | null = null;
  // Unseen until its html documents have loaded (clause 17.4), if it has any.
  host.style.visibility = 'hidden';
  (inline ? anchor! : document.body).append(host);
  host.dataset.kirora = '';
  let hidden: Element[] = [];
  let inViewObserver: IntersectionObserver | undefined;
  let stopFollowing: (() => void) | undefined;
  /** Enough of it is on the screen, and not hidden with the element it's beside. */
  let inView = false;
  let concealed = false;
  const tellInView = () => handlers.inView(inView && !concealed);
  let unlockScroll: (() => void) | undefined;
  // A tour's spotlight: the page dimmed round a rounded cut-out over the element, which
  // moves with it from step to step (correction 17).
  const { spotlight } = display;
  const spotlightBox =
    tooltip && spotlight
      ? h('div', {
          position: 'fixed',
          'border-radius': `${spotlight.borderRadius}px`,
          'box-shadow': `0 0 0 200vmax ${spotlight.overlay}`,
          'pointer-events': 'none',
        })
      : undefined;
  if (spotlightBox) {
    // Beside the shadowed holder, not in it: no shadow inside the cut-out.
    shadow.prepend(spotlightBox);
  }
  let glideTimer: ReturnType<typeof setTimeout> | undefined;
  let gone = false;
  /** Swiped away: it has already left, so it closes without its closing motion. */
  let swiped = false;
  // With reduced motion, a fade at most.
  const calmer = (asked: string) =>
    reducedMotion && (asked === 'slide' || asked === 'scale') ? 'fade' : asked;
  const enter = calmer(delivery.animation.enter);
  const exit = calmer(delivery.animation.exit);
  // From the edge it sits on, and back to it: a top banner or modal above, the others
  // below. A tooltip only fades or scales.
  const motion = (kind: string) =>
    tooltip && kind === 'slide'
      ? undefined
      : enterFrames(kind, vertical === 'flex-start');
  const entering = motion(enter);
  const leaving = motion(exit);
  if (banner) {
    swipeAway();
  }
  void current!.loaded.then((loaded) => {
    if (gone) {
      return;
    }
    if (!loaded) {
      handlers.htmlFailed();
      return;
    }
    previousFocus = document.activeElement as HTMLElement | null;
    host.style.visibility = '';
    handlers.shown();
    // The page behind can't be used until the message closes (clause 14.8): the
    // backdrop takes the pointer and the focus stays inside, and assistive technology
    // skips it. Other messages take no focus, and a banner is announced instead (16).
    hidden = !interrupting
      ? []
      : Array.from(document.body.children).filter(
          (element) =>
            element !== host &&
            !element.hasAttribute('aria-hidden') &&
            // Another Kirora message, such as a banner, stays reachable.
            !(element instanceof HTMLElement && element.dataset.kirora !== undefined),
        );
    hidden.forEach((element) => element.setAttribute('aria-hidden', 'true'));
    unlockScroll = interrupting ? lockScroll() : undefined;
    if (banner) {
      const announcement = h('div', VISUALLY_HIDDEN, {
        'aria-live': 'polite',
        lang: delivery.language,
        dir: delivery.direction,
      });
      shadow.append(announcement);
      // Set once the region exists, so screen readers notice the change.
      // As shown: a word's break between blocks, and nothing hidden.
      setTimeout(() => (announcement.textContent = content.innerText), 100);
    } else if (interrupting) {
      focusStart();
    }
    // Counted as displayed while at least half of it is in view (clause 15.2), or, for
    // one too tall for that, while it fills at least half the screen's height.
    if (typeof IntersectionObserver === 'function') {
      inViewObserver = new IntersectionObserver(
        (entries) => {
          const { intersectionRatio, intersectionRect } = entries[entries.length - 1]!;
          inView = intersectionRatio >= 0.5 || intersectionRect.height >= innerHeight / 2;
          tellInView();
        },
        // Asked at every hundredth: which one is half the screen depends on its height.
        { threshold: Array.from({ length: 101 }, (_, index) => index / 100) },
      );
      inViewObserver.observe(modal);
    } else {
      inView = true;
      tellInView();
    }
    stopFollowing = tooltip ? follow(anchor!, firstStep) : undefined;
    if (enter !== 'none') {
      backdrop.animate?.(FADE, appear);
    }
    if (entering) {
      modal.animate?.(entering, appear);
    }
    showScrollFade();
  });

  /**
   * Focus on the step's first heading, where a screen reader starts reading, or the
   * message itself without one (clause 14.8), at the step's top. The page stays where it
   * is, but for an inline message, which is part of it.
   */
  function focusStart(): void {
    const heading = content.querySelector<HTMLElement>('h2,h3');
    heading?.setAttribute('tabindex', '-1');
    // Focused for screen readers to start there, not as a control: no ring.
    heading?.style.setProperty('outline', 'none');
    const start = heading ?? (interrupting ? modal : content);
    if (inline) {
      start.focus();
    } else {
      focusWithoutScrolling(start);
    }
    content.scrollTop = 0;
  }

  return {
    showStep(stepId, back) {
      const step = delivery.steps.find(({ id }) => id === stepId);
      if (!step) {
        return;
      }
      // A tour's step moves beside its own element (correction 17).
      const element = tooltip ? anchorOf(delivery, stepId) : undefined;
      // The step leaving stays in view while the new one comes in.
      const leaving = reducedMotion || !content.animate ? undefined : leavingStep();
      drawStep(step);
      // Followed again even beside the same element: the step may take another side.
      if (element) {
        stopFollowing?.();
        stopFollowing = follow(element, stepId);
        glide();
      }
      // Its html documents, if it has any, fail as the first step's would (clause 17.4).
      const drawn = current!;
      void drawn.loaded.then((loaded) => {
        if (!loaded && !gone && current === drawn) {
          handlers.htmlFailed();
        }
      });
      // The top of the new step, its first heading focused (clause 14.8).
      focusStart();
      showScrollFade();
      // Without motion where the customer asks for less (clause 12.2).
      const kind = reducedMotion ? 'none' : delivery.animation.step;
      if (!leaving || kind === 'none') {
        leaving?.remove();
        return;
      }
      if (kind === 'fade') {
        content.animate(FADE, STEP);
        leaving.animate([...FADE].reverse(), { ...STEP, fill: 'forwards' });
      } else {
        // Pushed a whole width: forwards from the end, back from the start; the end is
        // the left in rtl.
        const way = (back ? -1 : 1) * (delivery.direction === 'rtl' ? -1 : 1);
        content.animate(
          [{ transform: `translateX(${way * 100}%)` }, { transform: 'none' }],
          STEP,
        );
        leaving.animate(
          [{ transform: 'none' }, { transform: `translateX(${-way * 100}%)` }],
          { ...STEP, fill: 'forwards' },
        );
      }
      setTimeout(() => leaving.remove(), TRANSITION_MS);
    },
    showProblems(problems) {
      for (const [key, field] of current!.fields) {
        field.showProblem(problems.find((problem) => problem.key === key)?.message);
      }
      current!.fields.get(problems[0]!.key)?.focus();
    },
    remove() {
      gone = true;
      current!.stop();
      inViewObserver?.disconnect();
      resized?.disconnect();
      stopFollowing?.();
      stopFollowingMode();
      hidden.forEach((element) => element.removeAttribute('aria-hidden'));
      unlockScroll?.();
      // Back where it was, if the message took the focus or the customer had moved it
      // inside; otherwise it stays wherever the customer is now.
      if (interrupting || document.activeElement === host) {
        if (previousFocus) {
          focusWithoutScrolling(previousFocus);
        }
      }
      // Closes with its exit, then goes: at once without one, or on a hidden page, where
      // no one would see it and animations may not run.
      if (exit === 'none' || !backdrop.animate || isPageHidden()) {
        host.remove();
        return;
      }
      // The page can be used again at once, while the message fades.
      for (const element of [host, backdrop, modal]) {
        element.style.pointerEvents = 'none';
      }
      backdrop.animate([...FADE].reverse(), disappear);
      if (leaving && !swiped) {
        modal.animate([...leaving].reverse(), disappear);
      }
      // A timer, not the animation's end, which an interrupted animation never reaches.
      setTimeout(() => host.remove(), Number(disappear.duration));
    },
  };

  /**
   * The spotlight glides to the step's element. Only then: while the page scrolls it
   * would trail behind.
   */
  function glide(): void {
    if (!spotlightBox || reducedMotion) {
      return;
    }
    spotlightBox.style.transition = `all ${TRANSITION_MS}ms ${STEP.easing}`;
    clearTimeout(glideTimer);
    glideTimer = setTimeout(() => (spotlightBox.style.transition = ''), TRANSITION_MS);
  }

  /**
   * Keeps the tooltip beside `element`, on the side with most room for `auto`, hidden
   * while the element is off screen. A tap outside or Escape closes it (clause 5.5).
   */
  function follow(element: HTMLElement, stepId: string): () => void {
    const asked =
      delivery.steps.find(({ id }) => id === stepId)?.target?.position ??
      display.position;
    // From the screen's edges, and from the element, past the arrow's point.
    const margin = 12;
    const gap = 14;
    const half = ARROW_PX / 2;
    // A square turned on its corner, behind the tooltip: half of it shows as an arrow
    // pointing at the element, in the tooltip's own colour.
    const arrow = h('div', {
      position: 'fixed',
      width: `${ARROW_PX}px`,
      height: `${ARROW_PX}px`,
      transform: 'rotate(45deg)',
      'pointer-events': 'none',
    });
    backdrop.insertBefore(arrow, modal);
    // Brought into view if it's in a scrolled area (clause 5.5).
    const first = element.getBoundingClientRect();
    if (first.bottom < 0 || first.top > innerHeight) {
      element.scrollIntoView?.({ block: 'nearest' });
    }
    let frame = 0;
    let placed = '';
    const place = () => {
      // Each frame, so it moves with the element however the page moves it. All is read
      // first, and written only when it changed, so this lays out the page at most once.
      frame = requestAnimationFrame(place);
      const rect = element.getBoundingClientRect();
      const { offsetWidth: width, offsetHeight: height } = modal;
      const offScreen =
        // Hidden or taken off the page: it has no place at all.
        (!rect.width && !rect.height) ||
        rect.bottom < 0 ||
        rect.top > innerHeight ||
        rect.right < 0 ||
        rect.left > innerWidth;
      const now = offScreen
        ? 'off'
        : [
            rect.left,
            rect.top,
            rect.width,
            rect.height,
            width,
            height,
            innerWidth,
            innerHeight,
          ].join();
      if (now === placed) {
        return;
      }
      placed = now;
      if (offScreen !== concealed) {
        concealed = offScreen;
        tellInView();
      }
      const visibility = offScreen ? 'hidden' : '';
      modal.style.visibility = visibility;
      arrow.style.visibility = visibility;
      if (spotlightBox) {
        const pad = spotlight!.padding;
        spotlightBox.style.visibility = visibility;
        spotlightBox.style.left = `${rect.left - pad}px`;
        spotlightBox.style.top = `${rect.top - pad}px`;
        spotlightBox.style.width = `${rect.width + 2 * pad}px`;
        spotlightBox.style.height = `${rect.height + 2 * pad}px`;
      }
      if (offScreen) {
        return;
      }
      const rtl = delivery.direction === 'rtl';
      const room = {
        top: rect.top,
        bottom: innerHeight - rect.bottom,
        start: rtl ? innerWidth - rect.right : rect.left,
        end: rtl ? rect.left : innerWidth - rect.right,
      };
      // The side it names when it fits there; otherwise, as for auto, the one with the
      // most room, so it never covers its element (correction 19).
      const named = asked as keyof typeof room;
      const side =
        asked !== 'auto' &&
        room[named] >=
          (named === 'top' || named === 'bottom' ? height : width) + gap + margin
          ? named
          : (Object.keys(room) as (keyof typeof room)[]).reduce((a, b) =>
              room[b] > room[a] ? b : a,
            );
      const left = side === 'start' ? !rtl : side === 'end' ? rtl : undefined;
      const x =
        left === undefined
          ? rect.left + rect.width / 2 - width / 2
          : left
            ? rect.left - width - gap
            : rect.right + gap;
      const y =
        side === 'top'
          ? rect.top - height - gap
          : side === 'bottom'
            ? rect.bottom + gap
            : rect.top + rect.height / 2 - height / 2;
      const placedX = Math.min(Math.max(x, margin), innerWidth - width - margin);
      const placedY = Math.min(Math.max(y, margin), innerHeight - height - margin);
      arrow.style.background = modal.style.background;
      modal.style.left = `${placedX}px`;
      modal.style.top = `${placedY}px`;
      // The arrow on the side facing the element, towards its middle, clear of the
      // rounded corners.
      const corner = theme.borderRadius + 8;
      const along = (from: number, size: number, middle: number) =>
        Math.min(Math.max(middle, from + corner), from + size - corner) - half;
      arrow.style.left = `${
        left === undefined
          ? along(placedX, width, rect.left + rect.width / 2)
          : left
            ? placedX + width - half
            : placedX - half
      }px`;
      arrow.style.top = `${
        left !== undefined
          ? along(placedY, height, rect.top + rect.height / 2)
          : side === 'top'
            ? placedY + height - half
            : placedY - half
      }px`;
    };
    place();
    const outside = (event: Event) => {
      if (!event.composedPath().includes(host)) {
        closeByTap(true);
      }
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        handlers.close(false);
      }
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', escape);
    return () => {
      cancelAnimationFrame(frame);
      arrow.remove();
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('keydown', escape);
    };
  }

  /**
   * A copy of the step on screen, over the content where it is, to animate away as the
   * next one comes in.
   */
  function leavingStep(): HTMLElement {
    const leaving = h('div', {
      position: 'absolute',
      top: `${content.offsetTop - content.scrollTop}px`,
      left: `${content.offsetLeft}px`,
      width: `${content.clientWidth}px`,
      display: 'flex',
      'flex-direction': 'column',
      'pointer-events': 'none',
    });
    leaving.setAttribute('aria-hidden', 'true');
    leaving.setAttribute('inert', '');
    leaving.append(...Array.from(content.childNodes));
    modal.append(leaving);
    return leaving;
  }

  /** Draws a step's root as the message's content, and its footer (clause 4.3). */
  function drawStep(step: Delivery['steps'][number]): void {
    const { root } = step;
    // The root's own fill, border and corners extend behind the close control's row
    // (clause 5.7), so they're the modal's.
    const box: Box =
      root.type === 'row' || root.type === 'column' || root.type === 'stack' ? root : {};
    // An inline message is part of the page: transparent unless it sets a colour (8.2).
    const under =
      color(box.backgroundColor) ?? (inline ? 'transparent' : 'var(--k-background)');
    modal.style.background = fill(box, under)!;
    // Its border as the root sets it: colour, width and style together.
    modal.style.border = effectStyle(box).border ?? '';
    // A message that fills the viewport has square corners (clause 5.3); otherwise the
    // theme's, unless its root sets its own. An inline card has only its own.
    modal.style.borderRadius = filling
      ? ''
      : (px(box.borderRadius ?? (inline ? undefined : theme.borderRadius)) ?? '');
    stepBox = box;
    disc.style.background = under;
    paintClose();
    // Into the colour under any gradient, which is near enough at the foot.
    scrollFade.style.background = `linear-gradient(to bottom, transparent, ${
      inline && !box.backgroundColor ? 'transparent' : under
    })`;
    const drawn = drawComponents(
      {
        ...root,
        backgroundColor: undefined,
        backgroundGradient: undefined,
        borderColor: undefined,
        borderWidth: undefined,
        borderStyle: undefined,
        borderRadius: undefined,
      } as Component,
      theme,
      handlers,
      delivery.direction,
      delivery.language,
    );
    // Never squeezed shorter than it is: a tall one scrolls.
    drawn.element.style.flexShrink = '0';
    const progress = drawProgress(delivery.steps.indexOf(step));
    if (progress && root.type === 'column') {
      drawn.element.prepend(progress);
    }
    // Progress above a root that isn't a column has margins of its own.
    if (over && (!progress || root.type === 'column')) {
      keepClear(root, drawn.element, progress);
    }
    pinnable =
      root.type === 'column' ? trailingButtons(root.children, drawn.element) : [];
    // A fullscreen message's root is as tall as the message (clause 7.2). Its words sit
    // at the top, and its last buttons (or else its last block) at the foot.
    if (mode === 'fullscreen') {
      drawn.element.style.flexGrow = '1';
      const foot = pinnable[0] ?? (drawn.element.lastElementChild as HTMLElement | null);
      if (root.type === 'column' && root.justify === 'start' && foot) {
        foot.style.marginTop = 'auto';
      }
    }
    current?.stop();
    current = drawn;
    content.textContent = '';
    if (progress && root.type !== 'column') {
      // Above a root that wouldn't lay it out so.
      progress.style.margin = '16px 16px 0';
      progress.style.flexShrink = '0';
      content.append(progress);
    }
    content.append(drawn.element, scrollFade);
    footer.textContent = '';
    footer.style.cssText = 'flex-shrink:0';
    // Names the dialog after the step's first heading, if it has one.
    const heading = content.querySelector('h2,h3');
    if (heading) {
      heading.id = 'k-title';
      modal.setAttribute('aria-labelledby', 'k-title');
    } else if (interrupting || tooltip) {
      // A dialog needs a name: its words, without a heading.
      content.id = 'k-content';
      modal.setAttribute('aria-labelledby', 'k-content');
    } else {
      modal.removeAttribute('aria-labelledby');
    }
  }

  /**
   * Keeps the step's first words beside the close control, and what follows them below it
   * (correction 24). A picture isn't moved: the control sits on it. `beside` and `above`
   * are what's left to keep clear, inside the containers around `component`; `gap` is
   * between it and what follows.
   */
  function keepClear(
    component: Component,
    element: HTMLElement,
    progress?: HTMLElement,
    beside = inset + 44,
    above = inset + 44,
    gap = 0,
    centred = false,
  ): void {
    const { type } = component;
    // A card that can be tapped keeps clear whole. The root, not placed yet, can't.
    const tapped = type === 'column' && !!component.actions && !!element.parentElement;
    if ((type === 'column' || type === 'stack') && !tapped) {
      const { padding = 0, align } = component;
      const [top, end] = (Array.isArray(padding) ? padding : [padding, padding]) as [
        number,
        number,
      ];
      beside -= end;
      above -= top;
      const [first, ...rest] = component.children;
      if (type === 'stack') {
        // Its first, usually a picture, fills it from the top; the rest are over that one,
        // near the control only when aligned to the top.
        component.children.forEach((child, index) => {
          const childElement = element.children[index] as HTMLElement;
          if (index && !/^top/.test(align ?? 'topStart')) {
            return;
          }
          const centred = index > 0 && align === 'top';
          if (index && isBadge(child)) {
            // Moved aside whole: room made inside it would stretch its background.
            reserveSpace(childElement, beside, 0, centred);
          } else {
            keepClear(child, childElement, undefined, beside, above, 0, centred);
          }
        });
      } else if (progress) {
        // 16 is its margin below.
        reserveSpace(progress, beside, above - 16, progress.style.textAlign === 'center');
      } else if (first && align !== 'stretch' && isBadge(first)) {
        // As wide as its words, it stays so: moved aside whole, as above.
        reserveSpace(
          element.firstElementChild as HTMLElement,
          beside,
          above - (rest.length > 0 ? (component.gap ?? 0) : gap),
          align === 'center',
        );
      } else if (first) {
        keepClear(
          first,
          element.firstElementChild as HTMLElement,
          undefined,
          beside,
          above,
          rest.length > 0 ? (component.gap ?? 0) : gap,
          align === 'center',
        );
      }
    } else if ('questionId' in component && type !== 'checkbox' && component.showLabel) {
      // Its label alone makes room; 6 is the label's margin below.
      reserveSpace(element.firstElementChild as HTMLElement, beside, above - 6, false);
    } else if (type === 'tabs' || ('questionId' in component && type !== 'checkbox')) {
      // Not a margin, which a fullscreen message's last block takes for its own.
      element.style.paddingTop = `${Math.max(0, above)}px`;
    } else if (type === 'image' || type === 'video') {
      // Room below one shorter than the control, whatever width it's drawn at.
      const { displayWidth, width, height } = component;
      const wide = displayWidth === 'fit' ? width : displayWidth;
      const across = typeof wide === 'number' ? `min(100%, ${wide}px)` : '100%';
      const tall =
        type === 'image' && component.displayHeight
          ? `${component.displayHeight}px`
          : `${across} * ${height / width}`;
      // Firefox 74 has no max(): there, as if the picture were at most 280 wide.
      const about =
        (type === 'image' && component.displayHeight) ||
        (Math.min(typeof wide === 'number' ? wide : 280, 280) * height) / width;
      element.style.marginBottom = `${Math.max(0, above - gap - about)}px`;
      element.style.marginBottom = `max(0px, ${above - gap}px - ${tall})`;
    } else if (type === 'html') {
      element.style.minHeight = `${Math.max(0, above - gap)}px`;
    } else {
      reserveSpace(
        element,
        beside,
        above - gap,
        centred ||
          ((type === 'text' || type === 'countdown') && component.align === 'center'),
        // Drawn no taller than they ask.
        type === 'divider'
          ? (component.thickness ?? 1)
          : type === 'progress'
            ? component.height
            : undefined,
      );
    }
  }

  /**
   * Ends `element` `beside` early, on both sides if centred, and makes it at least `above`
   * tall, or with room below it to match where its height is `fixed`.
   */
  function reserveSpace(
    { style }: HTMLElement,
    beside: number,
    above: number,
    centred: boolean,
    fixed?: number,
  ): void {
    if (beside > 0) {
      style.marginInlineEnd = `${beside}px`;
      if (centred) {
        style.marginInlineStart = `${beside}px`;
      }
      style.maxWidth = `calc(100% - ${centred ? 2 * beside : beside}px)`;
    }
    if (fixed !== undefined) {
      style.marginBottom = `${Math.max(0, above - fixed)}px`;
    } else if (above > 0) {
      style.minHeight = `${Math.max(above, parseFloat(style.minHeight) || 0)}px`;
    }
  }

  /**
   * Where the customer is in a message of several steps, above the step's content: dots,
   * or "Step 2 of 3", which is "2 / 3" in another language than English.
   */
  function drawProgress(index: number): HTMLElement | undefined {
    const { length } = delivery.steps;
    if (delivery.progress === 'none' || length < 2) {
      return undefined;
    }
    const english = /^en\b/i.test(delivery.language);
    const words = english ? `Step ${index + 1} of ${length}` : `${index + 1} / ${length}`;
    const element = h('div', {
      display: 'flex',
      'align-items': 'center',
      'margin-bottom': '16px',
      color: 'var(--k-text-65)',
      'font-size': '14px',
      'font-weight': '600',
      'line-height': '20px',
    });
    if (delivery.progress === 'text') {
      element.textContent = words;
      return element;
    }
    element.setAttribute('role', 'img');
    element.setAttribute('aria-label', words);
    for (let dot = 0; dot < length; dot++) {
      element.append(
        h('span', {
          width: '6px',
          height: '6px',
          'border-radius': '3px',
          'margin-inline-start': dot ? '6px' : '0',
          background: dot === index ? 'var(--k-accent)' : 'var(--k-accent-35)',
        }),
      );
    }
    return element;
  }

  /**
   * The elements of `root`'s last children that are buttons, or rows or columns of
   * nothing but buttons, in order; none when its last child is something else.
   */
  function trailingButtons(children: Component[], element: HTMLElement): HTMLElement[] {
    const buttons = (child: Component): boolean =>
      child.type === 'button' ||
      // A row or column of buttons, as templates wrap them.
      ((child.type === 'row' || child.type === 'column') &&
        child.children.length > 0 &&
        child.children.every(buttons));
    let count = 0;
    while (count < children.length && buttons(children[children.length - 1 - count]!)) {
      count++;
    }
    // Never the whole step: there must be words left to scroll.
    return count && count < children.length
      ? ([...element.children].slice(-count) as HTMLElement[])
      : [];
  }

  /**
   * The close symbol in a colour that shows on what is behind it (correction 24): the
   * text colour at 60% on the theme's background; on any other colour or a gradient,
   * whichever of the text and button text colours shows more, at 80%.
   */
  function paintClose(): void {
    const colorName = closeColorName();
    // Never cleared: that would leave the browser's own button colour, which is light in
    // a dark colour scheme.
    close.style.color = colorName ? `var(--k-${colorName})` : 'inherit';
    cross.style.opacity = colorName ? '.8' : '.6';
  }

  /** The theme colour that shows more behind the close symbol; none on the background. */
  function closeColorName(): 'buttonText' | 'text' | undefined {
    const mode = colorMode.isDark() ? 'dark' : 'light';
    const hex = (name: string) =>
      name.startsWith('#') ? name : theme.colors[name]?.[mode];
    const [text, buttonText, background] = ['text', 'buttonText', 'background'].map(hex);
    const { backgroundColor = 'background', backgroundGradient } = stepBox;
    let behind = hex(backgroundColor);
    if (!behind || !text || !buttonText) {
      return undefined;
    }
    // Over the content, the round backing covers the gradient.
    if (backgroundGradient && !over) {
      const stops = backgroundGradient.stops.map(({ color: stop, at }) => ({
        color: hex(stop),
        at,
      }));
      if (!stops.every((stop): stop is Gradient['stops'][number] => !!stop.color)) {
        // The browser draws no gradient with a colour the theme doesn't have.
        return undefined;
      }
      behind = gradientColorAt(
        { angle: backgroundGradient.angle, stops },
        behind,
        modal.clientWidth,
        modal.clientHeight,
        close.offsetLeft + close.offsetWidth / 2,
        close.offsetTop + close.offsetHeight / 2,
      );
    } else if (behind.toLowerCase() === background?.toLowerCase()) {
      return undefined;
    }
    return contrast(buttonText, behind) > contrast(text, behind) ? 'buttonText' : 'text';
  }

  /**
   * A banner follows a finger or pen sideways, or towards its own edge, and goes when
   * swiped past a third of its width or half its height, or flicked; otherwise it springs
   * back. A mouse uses the close control.
   */
  function swipeAway(): void {
    const towards = vertical === 'flex-start' ? -1 : 1;
    let start: { x: number; y: number; at: number; id: number } | undefined;
    let moving = false;
    /** The click that ends a swipe is still to come. */
    let swallow = false;
    /** Its size, measured once a swipe starts. */
    let size = { width: 1, height: 1 };
    const moved = (event: PointerEvent) => ({
      x: event.clientX - start!.x,
      // Only towards its own edge: up for a top banner, down for a bottom one.
      y: Math.max(0, (event.clientY - start!.y) * towards) * towards,
    });
    const onDown = (event: PointerEvent) => {
      if (event.pointerType === 'mouse' || !closable || handlers.isOpening()) {
        return;
      }
      swallow = false;
      start = { x: event.clientX, y: event.clientY, at: Date.now(), id: event.pointerId };
      moving = false;
    };
    const onMove = (event: PointerEvent) => {
      if (start?.id !== event.pointerId) {
        return;
      }
      const { x, y } = moved(event);
      // Not until it moves 8, so a tap on a button still works.
      if (!moving && Math.hypot(x, y) < 8) {
        return;
      }
      if (!moving) {
        moving = true;
        modal.setPointerCapture?.(event.pointerId);
        size = { width: modal.offsetWidth, height: modal.offsetHeight };
        modal.style.transition = 'none';
      }
      modal.style.transform = `translate(${x}px,${y}px)`;
      modal.style.opacity = String(
        Math.max(0.2, 1 - Math.max(Math.abs(x) / size.width, Math.abs(y) / size.height)),
      );
    };
    const onUp = (event: PointerEvent) => {
      if (start?.id !== event.pointerId) {
        return;
      }
      const { x, y } = moved(event);
      const speed = Math.hypot(x, y) / Math.max(1, Date.now() - start.at);
      const wasMoving = moving;
      start = undefined;
      moving = false;
      if (!wasMoving) {
        return;
      }
      swallow = true;
      setTimeout(() => (swallow = false));
      if (Math.abs(x) > size.width / 3 || Math.abs(y) > size.height / 2 || speed > 0.5) {
        // Away from where it went, then closed without the usual closing motion.
        modal.style.transition = `transform ${REDUCED_MOTION_MS}ms ${CLOSE_EASING}, opacity ${REDUCED_MOTION_MS}ms`;
        const out = (value: number, size: number) =>
          value === 0 ? 0 : Math.sign(value) * size;
        modal.style.transform = `translate(${out(x, innerWidth)}px,${out(y, size.height + 24)}px)`;
        modal.style.opacity = '0';
        swiped = true;
        handlers.close(false);
      } else {
        springBack();
      }
    };
    const springBack = () => {
      modal.style.transition = `transform ${REDUCED_MOTION_MS}ms ${STEP.easing}, opacity ${REDUCED_MOTION_MS}ms`;
      modal.style.transform = '';
      modal.style.opacity = '';
    };
    // The browser took the touch over, to scroll: that closes nothing, and the event has
    // no position of its own.
    const onCancel = (event: PointerEvent) => {
      if (start?.id === event.pointerId) {
        start = undefined;
        moving = false;
        springBack();
      }
    };
    modal.addEventListener('pointerdown', onDown);
    modal.addEventListener('pointermove', onMove);
    modal.addEventListener('pointerup', onUp);
    modal.addEventListener('pointercancel', onCancel);
    // A swipe that moved isn't a tap on what's under the finger.
    const onClick = (event: Event) => {
      if (swallow) {
        event.stopPropagation();
        event.preventDefault();
      }
    };
    modal.addEventListener('click', onClick, true);
  }
}

/** A container's fill, border and corners, which a step's root gives the modal. */
type Box = {
  backgroundColor?: string;
  backgroundGradient?: Gradient;
  borderColor?: string;
  borderRadius?: number;
};

/** Over a stack's first child: a row or column with an edge that shows, such as "New". */
const isBadge = (component: Component): boolean =>
  (component.type === 'row' || component.type === 'column') &&
  component.width !== 'fill' &&
  Boolean(
    component.backgroundColor ??
    component.backgroundGradient ??
    component.borderColor ??
    component.borderWidth,
  );

/** How a message enters: slide from the bottom, or the top, or scale up (clause 12.1). */
function enterFrames(kind: string, fromTop: boolean): Keyframe[] | undefined {
  if (kind === 'slide') {
    return [
      { transform: `translateY(${fromTop ? -SLIDE_PX : SLIDE_PX}px)` },
      { transform: 'none' },
    ];
  }
  if (kind === 'scale') {
    return [{ transform: 'scale(.9)' }, { transform: 'none' }];
  }
  return undefined;
}
