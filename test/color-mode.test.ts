import { afterEach, expect, it, vi } from 'vitest';
import { ColorMode } from '../src/in-app/color-mode.js';

/** A device whose dark mode can be switched. */
function fakeDevice(dark: boolean) {
  const device = Object.assign(new EventTarget(), { matches: dark });
  vi.stubGlobal('matchMedia', () => device);
  return (matches: boolean) => {
    device.matches = matches;
    device.dispatchEvent(new Event('change'));
  };
}

afterEach(() => vi.unstubAllGlobals());

it('is light on a dark device unless the site says otherwise', () => {
  const switchDevice = fakeDevice(true);
  const mode = new ColorMode(undefined, vi.fn());
  expect(mode.isDark()).toBe(false);
  // An inbox theme's own mode, `system` included, comes first.
  expect(mode.isDark('system')).toBe(true);
  mode.set('system');
  expect(mode.isDark()).toBe(true);
  switchDevice(false);
  expect(mode.isDark()).toBe(false);
  mode.set('dark');
  expect(mode.isDark()).toBe(true);
});

it('tells what is drawn of every change until it stops following', () => {
  const switchDevice = fakeDevice(false);
  const log = vi.fn();
  const mode = new ColorMode('system', log);
  const changed = vi.fn();
  // One that breaks is logged, and the rest still hear.
  let broken = false;
  mode.follow(() => {
    if (broken) {
      throw new Error('drawing broke');
    }
  });
  const stop = mode.follow(changed);
  switchDevice(true);
  broken = true;
  mode.set('light');
  expect(changed).toHaveBeenCalledTimes(2);
  expect(log).toHaveBeenCalledWith('error', expect.any(String), expect.any(Error));
  broken = false;
  stop();
  mode.set('dark');
  switchDevice(false);
  expect(changed).toHaveBeenCalledTimes(2);
});

it('ignores a scheme it does not know, and logs it', () => {
  const log = vi.fn();
  const mode = new ColorMode('dark', log);
  mode.set('auto');
  expect(mode.isDark()).toBe(true);
  expect(log).toHaveBeenCalledWith('error', "colorScheme isn't valid, so it's ignored");
});
