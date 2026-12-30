import { afterEach, describe, expect, it, vi } from 'vitest';
import { lockScroll } from '../src/in-app/scroll-lock.js';

/** A page whose scrollbar takes up 15px, with the site's own styles. */
function page(rootOverflow: string) {
  const root = {
    style: { overflowX: 'hidden', overflowY: '', paddingRight: '' },
    clientWidth: 985,
  };
  const body = { style: { overflowX: '', overflowY: 'auto', paddingRight: '10px' } };
  vi.stubGlobal('document', { documentElement: root, body });
  vi.stubGlobal('innerWidth', 1000);
  vi.stubGlobal('getComputedStyle', (element: unknown) =>
    element === root
      ? { overflowY: rootOverflow, paddingRight: '0px' }
      : { overflowY: 'auto', paddingRight: '10px' },
  );
  return { root, body };
}

describe('the page behind a modal', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('stays still until the last message closes, then gets its own styles back', () => {
    const { body } = page('visible');
    const first = lockScroll();
    // Without its scrollbar, the page keeps its width.
    expect(body.style).toEqual({
      overflowX: 'hidden',
      overflowY: 'hidden',
      paddingRight: '25px',
    });
    const second = lockScroll();
    first();
    first();
    expect(body.style.overflowY).toBe('hidden');
    second();
    expect(body.style).toEqual({
      overflowX: '',
      overflowY: 'auto',
      paddingRight: '10px',
    });
  });

  it('is held by the root when the root is what scrolls', () => {
    const { root, body } = page('scroll');
    const unlock = lockScroll();
    expect(root.style).toEqual({
      overflowX: 'hidden',
      overflowY: 'hidden',
      paddingRight: '15px',
    });
    expect(body.style.overflowY).toBe('auto');
    unlock();
    expect(root.style).toEqual({ overflowX: 'hidden', overflowY: '', paddingRight: '' });
  });
});
