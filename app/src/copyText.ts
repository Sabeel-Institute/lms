import { Share } from 'react-native';

/**
 * Hand a link on. The phone's own share sheet, which has Copy in it and the
 * chat it is usually copied into; a clipboard of our own would be a native
 * module for one button. The web sibling copies.
 */
export const COPY_WORD = 'Share link';

export async function copyText(text: string): Promise<string | null> {
  await Share.share({ message: text });
  return null;
}
