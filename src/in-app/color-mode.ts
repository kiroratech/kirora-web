import type { ColorScheme } from '../types.js';
import type { Log } from '../utils/log.js';

const SCHEMES: unknown[] = ['light', 'dark', 'system'];

/**
 * Whether in-app messages and the inbox are drawn light or dark: `colorScheme` and
 * `setColorScheme()`. In the main code, so it's kept before the in-app code arrives.
 */
export class ColorMode {
  /** Light unless the site says, as most sites are, whatever the visitor's device. */
  private scheme: ColorScheme = 'light';
  private readonly listeners = new Set<() => void>();

  constructor(
    scheme: unknown,
    private readonly log: Log,
  ) {
    this.set(scheme);
  }

  /** Never throws. An invalid scheme is ignored, with an error logged. */
  set(scheme: unknown = 'light'): void {
    if (!SCHEMES.includes(scheme)) {
      this.log('error', "colorScheme isn't valid, so it's ignored");
      return;
    }
    this.scheme = scheme as ColorScheme;
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (error) {
        this.log('error', 'Could not change the colour scheme', error);
      }
    }
  }

  isDark(scheme = this.scheme): boolean {
    return scheme === 'system' ? deviceIsDark().matches : scheme === 'dark';
  }

  /** Calls `listener` when the scheme or the device's mode changes, until stopped. */
  follow(listener: () => void): () => void {
    const device = deviceIsDark();
    this.listeners.add(listener);
    device.addEventListener('change', listener);
    return () => {
      this.listeners.delete(listener);
      device.removeEventListener('change', listener);
    };
  }
}

const deviceIsDark = () => matchMedia('(prefers-color-scheme: dark)');
