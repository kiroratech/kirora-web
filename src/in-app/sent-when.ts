/** The date and time formats made so far, by language and kind. */
const formats = new Map<string, unknown>();

/**
 * When it was sent, short, in the message's language: "now", "5 min", "3 h", "Yesterday",
 * "Mon", "2 Dec", "2 Dec 2025".
 */
export function sentWhen(sentAt: number, language: string, now = Date.now()): string {
  /** Made once per language and kind: making one costs far more than using it. */
  const made = <Format>(kind: string, make: () => Format): Format => {
    const key = `${language}|${kind}`;
    if (!formats.has(key)) {
      formats.set(key, make());
    }
    return formats.get(key) as Format;
  };
  const minutes = Math.floor((now - sentAt) / 60_000);
  const sent = new Date(sentAt);
  const today = new Date(now);
  const days = Math.round(
    (new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime() -
      new Date(sent.getFullYear(), sent.getMonth(), sent.getDate()).getTime()) /
      86_400_000,
  );
  const english = /^en\b/i.test(language);
  try {
    if (minutes < 1) {
      return made(
        'r',
        () => new Intl.RelativeTimeFormat(language, { numeric: 'auto' }),
      ).format(0, 'second');
    }
    if (minutes < 60 || (minutes < 24 * 60 && days === 0)) {
      const [value, unit] =
        minutes < 60 ? [minutes, 'minute'] : [Math.floor(minutes / 60), 'hour'];
      return english
        ? `${value} ${unit === 'minute' ? 'min' : 'h'}`
        : made(
            unit,
            () =>
              new Intl.NumberFormat(language, {
                style: 'unit',
                unit,
                unitDisplay: 'short',
              }),
          ).format(value);
    }
    if (days === 1) {
      const yesterday = made(
        'r',
        () => new Intl.RelativeTimeFormat(language, { numeric: 'auto' }),
      ).format(-1, 'day');
      return yesterday.charAt(0).toLocaleUpperCase(language) + yesterday.slice(1);
    }
    if (days < 7) {
      return made(
        'w',
        () => new Intl.DateTimeFormat(language, { weekday: 'short' }),
      ).format(sent);
    }
    const year = sent.getFullYear() !== today.getFullYear();
    return made(
      `d${year}`,
      () =>
        new Intl.DateTimeFormat(language, {
          day: 'numeric',
          month: 'short',
          ...(year && { year: 'numeric' }),
        }),
    ).format(sent);
  } catch {
    // A browser without these formats, or a language it doesn't know.
    return sent.toLocaleDateString();
  }
}

/** When it was sent, in full, in the message's language if the browser knows it. */
export function sentOn(sentAt: number, language: string): string {
  const sent = new Date(sentAt);
  try {
    return sent.toLocaleString(language);
  } catch {
    return sent.toLocaleString();
  }
}
