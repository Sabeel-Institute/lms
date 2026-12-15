import type { PickedSheet } from './sheetFileTypes';

/**
 * The phone side of reading a spreadsheet: there is none. Students are
 * imported on the web only (`accountCreation.ts`), so the two readers are in
 * the web sibling and out of the phone's bundle.
 */
export async function pickSheet(): Promise<PickedSheet | null> {
  return null;
}
