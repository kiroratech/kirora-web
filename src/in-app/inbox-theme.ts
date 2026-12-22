// The site's own look for the inbox (`inboxTheme` and `setInboxTheme()`), checked.

import type { Log } from '../utils/log.js';

/** The `inboxTheme` option, as checked: what it sets wins over the workspace's theme. */
export type InboxTheme = {
  colors: Record<string, { light: string; dark: string }>;
  fontFamily?: string;
  baseFontSize?: number;
  borderRadius?: number;
  panelWidth?: number;
  shadow?: 'none' | 'small' | 'large';
  /** Absent: the system's mode. */
  mode?: 'light' | 'dark';
};

const HEX = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

/** A hex colour as `#rrggbb` or `#rrggbbaa`, or undefined. */
function hex(value: unknown): string | undefined {
  if (typeof value !== 'string' || !HEX.test(value)) {
    return undefined;
  }
  return value.length === 4
    ? value.replace(/[0-9a-f]/gi, (digit) => digit + digit)
    : value;
}

const RANGES: Record<string, [number, number]> = {
  baseFontSize: [12, 20],
  borderRadius: [0, 64],
  panelWidth: [320, 640],
};
const CHOICES: Record<string, unknown[]> = {
  shadow: ['none', 'small', 'large'],
  mode: ['light', 'dark', 'system'],
};

/**
 * Checks the `inboxTheme` option. An invalid value is dropped with an error logged, and
 * the rest still apply.
 */
export function checkInboxTheme(raw: unknown, log: Log): InboxTheme | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  const drop = (key: string) =>
    log('error', `inboxTheme: ${key} isn't valid, so it's ignored`);
  if (typeof raw !== 'object') {
    drop('the theme');
    return undefined;
  }
  const theme: Record<string, unknown> & InboxTheme = { colors: {} };
  for (const [key, value] of Object.entries(raw)) {
    const range = RANGES[key];
    if (key === 'colors' && typeof value === 'object' && value) {
      for (const [name, color] of Object.entries(value as Record<string, unknown>)) {
        const pair = (
          typeof color === 'string' ? { light: color, dark: color } : Object(color)
        ) as {
          light?: unknown;
          dark?: unknown;
        };
        const light = hex(pair.light);
        const dark = hex(pair.dark);
        if (/^[a-z][A-Za-z0-9]{0,31}$/.test(name) && light && dark) {
          theme.colors[name] = { light, dark };
        } else {
          drop(`colors.${name}`);
        }
      }
    } else if (
      range
        ? typeof value === 'number' && value >= range[0] && value <= range[1]
        : CHOICES[key]
          ? CHOICES[key].includes(value)
          : key === 'fontFamily' &&
            typeof value === 'string' &&
            /^.{1,100}$/.test(value.trim())
    ) {
      theme[key] = value;
    } else {
      drop(key);
    }
  }
  if (theme.mode === ('system' as never)) {
    delete theme.mode;
  }
  return theme;
}
