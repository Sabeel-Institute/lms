/** Longer than any meeting link with its passcode. */
export const MAX_JOIN_URL = 1_000;

/**
 * Why an address cannot be a class's join link, in a sentence; null when it
 * can. `https://` only: it opens on students' phones from inside the app, so
 * a `javascript:` or `http:` address has no business there.
 */
export function joinLinkProblem(url: string): string | null {
  if (!/^https:\/\//i.test(url)) return 'The link must start with https://';
  if (url.length > MAX_JOIN_URL) return `That link is too long (${MAX_JOIN_URL} characters at most).`;
  if (!/^https:\/\/[^\s/?#]+\.[^\s/?#]+\S*$/i.test(url)) return 'That does not look like a link. Copy the whole address and paste it again.';
  return null;
}
