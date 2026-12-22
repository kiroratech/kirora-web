// Which links a message may open (Message Format clause 17.3), shared by messages on
// screen and inbox entries.

/** Schemes that can run code or read local data, never opened; and http. */
const REFUSED_SCHEMES = [
  'http',
  'javascript',
  'data',
  'file',
  'blob',
  'content',
  'intent',
  'vbscript',
];

/** A URL's scheme, lower case, or '' for none. */
const schemeOf = (url: string): string =>
  /^([a-z][a-z0-9+.-]*):/i.exec(url)?.[1]?.toLowerCase() ?? '';

/** Whether `url` may open: https, or one of the site's `linkSchemes`. */
export function mayOpen(url: string, linkSchemes: readonly string[]): boolean {
  const scheme = schemeOf(url);
  return (
    !REFUSED_SCHEMES.includes(scheme) &&
    (scheme === 'https' || linkSchemes.some((listed) => listed.toLowerCase() === scheme))
  );
}
