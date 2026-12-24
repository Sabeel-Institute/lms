/** Letters only as they sound: case and accents out, so "fatima" finds "Fátima". */
const plain = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

/** Whether a name holds every word typed, in any order: "khan ali" finds Ali Khan. */
export function matchesName(name: string, search: string): boolean {
  const n = plain(name);
  return plain(search).split(/\s+/).every((word) => n.includes(word));
}
