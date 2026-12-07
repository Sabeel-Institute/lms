// Web side of the icon-font seam (native sibling: iconFont.ts).
import { Icon } from './icons';

/**
 * Start loading the icon font before anything renders, and drop a slow load.
 *
 * On web, `@expo/vector-icons` loads the font from the first `Icon` to mount:
 * that icon draws nothing until expo-font's check finishes, and the check gives
 * up after 12 s with a rejection nothing catches. On a slow connection that one
 * icon (the first in the nav) stayed blank for the session and Sentry got
 * "12000ms timeout exceeded".
 *
 * Calling `loadFont` first injects the `@font-face` rule at once, so every
 * `Icon` that mounts later finds the font registered and draws; the browser
 * swaps the glyphs in when the file arrives. A rejection here only means the
 * check timed out, not that the font failed, so it is dropped rather than
 * reported: slow reads already flag slow connections.
 */
export function loadIconFont(): void {
  Icon.loadFont().catch(() => {});
}
