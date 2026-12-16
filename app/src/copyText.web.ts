export const COPY_WORD = 'Copy link';

/** Copies, and says so: nothing else on the page shows that it happened. */
export async function copyText(text: string): Promise<string | null> {
  await navigator.clipboard.writeText(text);
  return 'Copied.';
}
