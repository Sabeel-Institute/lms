/**
 * A map value only when the key is the map's own — never an inherited member
 * such as `constructor` or `toString`.
 *
 * Firestore maps decode as plain objects, and request ids reach several maps
 * directly (a recording's media, an item's files). Indexing without this let
 * `itemId: 'constructor'` find `Object` as a truthy entry, then spread it into
 * a malformed media record or sign a URL for an undefined key.
 */
export function own<T>(map: Record<string, T> | undefined, key: string): T | undefined {
  return map && Object.hasOwn(map, key) ? map[key] : undefined;
}
