// Draws a message's custom html and videos (Message Format clauses 6.11 and 17.4).

import { settledBy } from '../utils/timeout.js';
import type { DrawContext } from './components.js';
import type { Component } from './delivery.js';
import { prefersReducedMotion, COVER_STYLE, h, interactive, px, svg } from './dom.js';

/** A document that hasn't loaded in this long has failed (clause 17.4). */
const HTML_LOAD_MS = 5_000;
/** How long a click or key press counts as the customer's (user activation, ~5 s). */
const ACTIVATION_MS = 5_000;

/**
 * Runs first in an html document: `kirora.perform(action)`, and the document's height for
 * a component without one, with whether only the frame's height has just changed. It's
 * where the lowest element ends: `scrollHeight` is never less than the frame's own height.
 */
const BRIDGE_SCRIPT =
  'window.kirora={perform:function(a){parent.postMessage({kirora:"perform",action:a},"*")}};' +
  'addEventListener("load",function(){var r=!1,w=innerWidth,e=document.documentElement,' +
  // What a closed section or a clipping box hides takes no room. The page's own overflow
  // is the frame's.
  'm=function(n){var h=n.getBoundingClientRect().bottom+scrollY;' +
  'if(n===e||n===document.body||getComputedStyle(n).overflowY==="visible"&&(n.tagName!=="DETAILS"||n.open))' +
  'for(var c=n.firstElementChild;c;c=c.nextElementSibling)h=Math.max(h,m(c));return h},' +
  's=function(){' +
  'parent.postMessage({kirora:"height",height:Math.min(e.scrollHeight,Math.ceil(m(e))),resized:r},"*")};s();' +
  'addEventListener("resize",function(){r=w===(w=innerWidth);' +
  'requestAnimationFrame(function(){setTimeout(function(){r=!1})})});' +
  'if(window.ResizeObserver)new ResizeObserver(s).observe(e)});';

/**
 * A custom HTML document, in a frame with a unique origin and a CSP that allows only
 * images and fonts over https, so it reaches nothing of the page's or the network's
 * (clause 17.4). It can only ask for actions, by message, which are checked.
 */
export function drawHtml(
  { handlers, loading, stops }: DrawContext,
  html: Extract<Component, { type: 'html' }>,
): HTMLElement {
  const frame = h(
    'iframe',
    {
      display: 'block',
      width: '100%',
      height: `${html.height ?? 0}px`,
      border: '0',
    },
    { sandbox: 'allow-scripts', title: html.title },
  ) as HTMLIFrameElement;
  // First, before anything of the document: a script it holds can't run sooner.
  frame.srcdoc =
    '<!DOCTYPE html><meta http-equiv="Content-Security-Policy" content="' +
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
    "img-src https:; font-src https:; form-action 'none'\">" +
    `<script>${BRIDGE_SCRIPT}</script>` +
    html.html.replace(/^\s*<!doctype[^>]*>/i, '');
  let loads = 0;
  frame.addEventListener('load', () => {
    // A second load is the document navigating itself, which it may not do: it goes,
    // and the message shows the rest.
    if (++loads > 1) {
      frame.remove();
    }
  });
  // Loaded once the bridge reports a height. A site's CSP can stop the bridge from
  // running (an inline script), which leaves the frame empty: that fails as a document
  // that never loads.
  let bridged = () => {};
  loading.push(
    settledBy(
      new Promise<void>((resolve) => (bridged = resolve)),
      Date.now() + HTML_LOAD_MS,
    ),
  );
  // A tap inside the frame never reaches the page. A gesture the page saw lately could
  // be what activated it, even if the frame later took the focus by script.
  let pageGestureAt = -Infinity;
  /** Tab is being pressed, which moves the focus into the frame without a tap. */
  let tabbing = false;
  const onGesture = (event: Event) => {
    tabbing = event instanceof KeyboardEvent && /^(Tab|Shift)$/.test(event.key);
    if (tabbing) {
      // Only until the focus has moved, which can take Chrome a moment: a tap in the
      // frame later isn't seen here.
      setTimeout(() => (tabbing = false), 100);
    } else {
      pageGestureAt = performance.now();
    }
  };
  /** The height it was given last, and by how much more than before. */
  let [shown, grew, echoes] = [0, 0, 0];
  // Chrome doesn't let a frame take the focus by script; others may.
  const { featurePolicy } = document as {
    featurePolicy?: { features(): string[] };
  };
  const focusNeedsTap = featurePolicy
    ?.features()
    .includes('focus-without-user-activation');
  let focusedAt = -Infinity;
  const onBlur = () => {
    if (
      focusNeedsTap &&
      !tabbing &&
      (frame.getRootNode() as ShadowRoot).activeElement === frame
    ) {
      focusedAt = performance.now();
    }
  };
  const onMessage = (event: MessageEvent) => {
    if (event.source !== frame.contentWindow) {
      return;
    }
    const data = event.data as {
      kirora?: unknown;
      action?: unknown;
      height?: unknown;
      resized?: unknown;
    };
    if (data?.kirora === 'perform') {
      // A tap in the frame is seen here as the page's user activation, and leaves the
      // frame focused. A tap elsewhere on the page activates it too, but takes the
      // focus away; one the page saw lately doesn't count, unless the focus has
      // moved to the frame since, where only a tap can move it.
      const tapped =
        (navigator as { userActivation?: { isActive: boolean } }).userActivation
          ?.isActive === true &&
        (frame.getRootNode() as Document | ShadowRoot).activeElement === frame &&
        (performance.now() - pageGestureAt > ACTIVATION_MS || focusedAt > pageGestureAt);
      handlers.htmlAction(html.id, data.action, tapped);
    } else if (data?.kirora === 'height') {
      bridged();
      const height = Number(data.height);
      // As tall as the frame itself (`100vh`) and a little more, it would grow for ever.
      const growth = height - shown;
      // One that echoes still does when the page's width changes.
      echoes =
        (data.resized || echoes > 2) && growth > 0 && growth === grew ? echoes + 1 : 0;
      // Shorter only because the frame is (`90vh`), it would shrink for ever.
      const shrinks = data.resized && growth < 0;
      if (html.height === undefined && height > 0 && echoes < 3 && !shrinks) {
        frame.style.height = `${Math.min(height, 2_000)}px`;
        [shown, grew] = [height, growth];
      }
    }
  };
  addEventListener('blur', onBlur);
  addEventListener('message', onMessage);
  addEventListener('pointerdown', onGesture, true);
  addEventListener('keydown', onGesture, true);
  stops.push(() => {
    removeEventListener('blur', onBlur);
    removeEventListener('message', onMessage);
    removeEventListener('pointerdown', onGesture, true);
    removeEventListener('keydown', onGesture, true);
  });
  return frame;
}

/**
 * A video: its poster and a play button, and nothing downloaded until it plays. An MP4
 * file plays here; YouTube and Vimeo in their own players (clause 6.11).
 */
export function drawVideo(
  { handlers, stops }: DrawContext,
  video: Extract<Component, { type: 'video' }>,
): HTMLElement {
  const { source } = video;
  const element = h('div', {
    position: 'relative',
    overflow: 'hidden',
    background: '#000',
    'border-radius': px(video.borderRadius),
  });
  // The space is kept before the poster loads.
  element.append(h('div', { 'padding-top': `${(video.height / video.width) * 100}%` }));
  const poster = h(
    'img',
    { position: 'absolute', ...COVER_STYLE, 'object-fit': 'cover' },
    { src: video.poster, alt: '' },
  );
  const play = h(
    'button',
    {
      position: 'absolute',
      top: '50%',
      left: '50%',
      width: '56px',
      height: '56px',
      margin: '-28px 0 0 -28px',
      'border-radius': '50%',
      background: 'var(--k-accent)',
      color: 'var(--k-buttonText)',
      display: 'flex',
      'align-items': 'center',
      'justify-content': 'center',
      // Stands out on a light or a busy poster.
      'box-shadow': '0 2px 12px rgba(0,0,0,.35)',
      transition: 'transform .12s',
    },
    { type: 'button', 'aria-label': `Play video: ${video.label}` },
  );
  play.append(svg('M9 6.5v11l9-5.5z', 28, 0, 'currentColor'));
  interactive(play, ({ hover, pressed }) => {
    play.style.transform = pressed ? 'scale(.96)' : hover ? 'scale(1.06)' : '';
  });
  let player: HTMLVideoElement | HTMLIFrameElement | undefined;
  let started = false;
  let completed = false;
  /** The customer paused it, or it reached its end: it doesn't start again by itself. */
  let waitsForCustomer = false;
  /** It starts by itself, and half of it shows. */
  let inView = false;
  let pausing = false;

  const showPoster = (playable: boolean) => {
    player?.remove();
    player = undefined;
    element.append(poster);
    if (playable) {
      element.append(play);
    }
  };
  const fail = () => {
    showPoster(false);
    handlers.video(video.id, 'failed');
  };
  const pause = () => {
    if (player instanceof HTMLVideoElement) {
      // One the customer paused stays where it is.
      if (!player.paused) {
        pausing = true;
        player.pause();
      }
    } else if (player) {
      // A service's player can't be paused from here: it goes, and can play again.
      showPoster(true);
    }
  };
  const start = (byItself: boolean) => {
    if (player) {
      if (player instanceof HTMLVideoElement) {
        void player.play().catch(() => undefined);
      }
      return;
    }
    poster.remove();
    play.remove();
    if (source.kind === 'file') {
      const file = h(
        'video',
        { position: 'absolute', ...COVER_STYLE, background: '#000' },
        { src: source.url, poster: video.poster, controls: '', playsinline: '' },
      ) as HTMLVideoElement;
      file.setAttribute('aria-label', video.label);
      // Silent when it starts by itself, until the customer turns the sound on.
      file.muted = byItself;
      file.loop = video.loop;
      file.addEventListener('playing', () => {
        if (!started) {
          started = true;
          handlers.video(video.id, 'started');
        }
      });
      const complete = () => {
        if (!completed) {
          completed = true;
          handlers.video(video.id, 'completed');
        }
      };
      file.addEventListener('ended', complete);
      // A looping video never ends: it reached the end when it goes back to the start.
      let at = 0;
      file.addEventListener('timeupdate', () => {
        if (file.currentTime < at - 1 && at > file.duration - 1.5) {
          complete();
        }
        at = file.currentTime;
      });
      file.addEventListener('play', () => {
        waitsForCustomer = false;
      });
      file.addEventListener('pause', () => {
        waitsForCustomer ||= !pausing;
        pausing = false;
      });
      file.addEventListener('error', fail);
      player = file;
      element.append(file);
      if (!byItself) {
        // The play button it was on has gone.
        file.focus();
      }
      file.play().catch((error: unknown) => {
        // A browser that refuses to start it shows its controls, and one paused before
        // it loaded can still play. Anything else failed.
        const { name } = Object(error) as { name?: unknown };
        if (player === file && name !== 'NotAllowedError' && name !== 'AbortError') {
          fail();
        }
      });
      return;
    }
    // Only a tap starts one: the format allows autoplay for video files alone.
    const address =
      source.kind === 'youtube'
        ? `https://www.youtube-nocookie.com/embed/${source.videoId}?autoplay=1&playsinline=1`
        : `https://player.vimeo.com/video/${source.videoId}?autoplay=1${source.hash ? `&h=${source.hash}` : ''}`;
    const frame = h(
      'iframe',
      { position: 'absolute', ...COVER_STYLE, border: '0' },
      {
        src: address,
        title: video.label,
        allow: 'autoplay; fullscreen; picture-in-picture; encrypted-media',
        allowfullscreen: '',
        referrerpolicy: 'strict-origin-when-cross-origin',
      },
    ) as HTMLIFrameElement;
    player = frame;
    element.append(frame);
    frame.focus();
    if (!started) {
      started = true;
      handlers.video(video.id, 'started');
    }
  };
  play.addEventListener('click', () => start(false));
  showPoster(true);
  poster.addEventListener('error', () => poster.remove(), { once: true });

  // Stops in the background (clause 6.11), and goes on when the page is back.
  const onVisibility = () => {
    if (document.visibilityState === 'hidden') {
      pause();
    } else if (inView && !waitsForCustomer) {
      start(true);
    }
  };
  document.addEventListener('visibilitychange', onVisibility);
  // Starts by itself, silent, only while half of it shows, and not for a customer who
  // asked for less motion or less data.
  const connection = (navigator as { connection?: { saveData?: boolean } }).connection;
  const observer =
    video.autoplay &&
    typeof IntersectionObserver === 'function' &&
    !prefersReducedMotion() &&
    connection?.saveData !== true
      ? new IntersectionObserver(
          (entries) => {
            // The latest: a busy page is told several at once.
            inView = entries[entries.length - 1]!.intersectionRatio >= 0.5;
            if (inView) {
              onVisibility();
            } else {
              pause();
            }
          },
          { threshold: 0.5 },
        )
      : undefined;
  observer?.observe(element);
  stops.push(() => {
    document.removeEventListener('visibilitychange', onVisibility);
    observer?.disconnect();
    pause();
    player?.remove();
  });
  return element;
}
