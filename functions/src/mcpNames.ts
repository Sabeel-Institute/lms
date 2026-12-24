/**
 * Which one a teacher means by a name.
 *
 * NOT A SEARCH BOX. People and Library narrow a list the person is looking
 * at, so they match anywhere in a word and let the eye do the rest. Here the
 * match IS the answer, and a wrong one hands over another student's record as
 * theirs: "Ali Raza" is not Khalid Raza, for the "ali" in Khalid. So the
 * closest kind of match wins outright, and the middle of a word is no match.
 */

const plain = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim();
/** A name's words: "Session 1 — Al-Fatihah" is session, 1, al, fatihah. */
const words = (s: string) => plain(s).split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/**
 * The items `wanted` names, by the closest match any of them makes: the whole
 * name; every word asked for, whole, in any order ("Ahmed Khan" is Ahmed Raza
 * Khan); or the beginnings of its words ("Fatim"). An email address is itself
 * or nothing.
 */
export function named<T>(items: readonly T[], wanted: string, names: (item: T) => (string | null | undefined)[]): T[] {
  const said = (item: T) => names(item).filter((n): n is string => !!n);
  const hits = (fits: (name: string) => boolean) => items.filter((i) => said(i).some(fits));
  const whole = hits((n) => plain(n) === plain(wanted));
  if (whole.length || wanted.includes('@')) return whole;
  const asked = words(wanted);
  if (asked.length === 0) return [];
  const byWord = hits((n) => {
    const has = words(n);
    return asked.every((a) => has.includes(a));
  });
  if (byWord.length) return byWord;
  return hits((n) => {
    const has = words(n);
    return asked.every((a) => has.some((h) => h.startsWith(a)));
  });
}
