/**
 * The files behind the answers: a teacher's handouts and assignment files,
 * what students handed in, and class recordings, as links that expire — and,
 * where an assistant can use it, what a document says.
 *
 * Reading a student's PDF or Word file here matters because most assistants
 * cannot open a link themselves. Class media never passes through: a
 * recording is a link and nothing else (CLAUDE.md, "Playback URLs expire").
 */
import { strFromU8, unzipSync } from 'fflate';
import { SIGNED_URL_TTL_MS, itemLabel, type AttachmentFile, type RecordingDoc } from '@sabeel/shared';
import { READ_URL_TTL_MS } from './attachments';
import { signGet } from './mediaStore';
import { at } from './mcpAnswers';

/** What one tool answer may carry of the files themselves; past it, a file is its link. */
const MAX_READ_BYTES = 10 * 2 ** 20;
const MAX_IMAGE_BYTES = 3 * 2 ** 20;
/**
 * How many characters of files, students' answers or a spreadsheet one answer
 * says in all. More is refused or cut short by the assistants themselves, and
 * then nobody is told what is missing.
 */
export const MAX_SAID_CHARS = 80_000;
/** A Word or PowerPoint file's text parts, unzipped: far past any real one, short of a zip bomb. */
const MAX_UNZIPPED_BYTES = 30 * 2 ** 20;

export type Content = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };

/** The words of a Word or PowerPoint file: each paragraph a line, slide by slide. */
export function officeText(bytes: Uint8Array): string {
  let left = MAX_UNZIPPED_BYTES;
  const parts = unzipSync(bytes, {
    filter: (f) => {
      if (!/^(word\/document|ppt\/slides\/slide\d+)\.xml$/.test(f.name)) return false;
      left -= f.originalSize;
      return left >= 0;
    },
  });
  const slide = (name: string) => Number(/\d+/.exec(name)?.[0] ?? 0);
  return Object.keys(parts)
    .sort((a, b) => slide(a) - slide(b))
    .map((name) =>
      strFromU8(parts[name])
        .split(/<\/(?:w|a):p>/)
        .map((p) =>
          // `[^<>]`, never `[^>]`: a file of nothing but `<w:t ` would
          // otherwise be read to its end once for each of them.
          [...p.matchAll(/<(?:w|a):t(?:\s[^<>]*)?>([^<]*)<|<(w:tab|w:br|a:br)\b/g)].map((m) => (m[2] ? ' ' : m[1])).join(''),
        )
        .join('\n')
        .trim(),
    )
    .join('\n\n')
    .replace(/&(lt|gt|quot|apos|amp);/g, (_, e: string) => ({ lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' })[e] ?? '');
}

async function pdfText(bytes: Uint8Array): Promise<string> {
  const { extractText } = await import('unpdf');
  return (await extractText(bytes, { mergePages: true })).text.trim();
}

/** What a file says, as an assistant can take it in; a sentence saying why not, for one it cannot. */
async function contentOf(file: AttachmentFile, url: string): Promise<Content | string> {
  const kind = file.contentType;
  const image = kind.startsWith('image/');
  const words = kind === 'text/plain' || kind === 'application/pdf' || /wordprocessingml|presentationml/.test(kind);
  if (!image && !words) return 'Not a kind of file that can be read here. Give the person the link.';
  if (file.sizeBytes > (image ? MAX_IMAGE_BYTES : MAX_READ_BYTES)) return 'Too large to read here. Give the person the link.';
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) return 'The file could not be fetched.';
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (image) return { type: 'image', data: Buffer.from(bytes).toString('base64'), mimeType: kind };
  let text: string;
  try {
    text = kind === 'text/plain' ? strFromU8(bytes) : kind === 'application/pdf' ? await pdfText(bytes) : officeText(bytes);
  } catch {
    // A student's file, damaged or locked with a password: theirs to say, not a fault of ours.
    return 'The file could not be read: it may be damaged or locked. Give the person the link.';
  }
  if (!text) return 'There is no text in this file: it is probably a scan or a photo. Give the person the link.';
  return { type: 'text', text };
}

/** Each file's link and, asked for, what it says, until the answer has carried all it may. */
export async function filesAnswer(files: { of: string; file: AttachmentFile }[], read: boolean): Promise<Content[]> {
  const FULL = 'Left out: this answer is full. Ask for this file on its own.';
  const out: Content[] = [];
  let left = MAX_READ_BYTES;
  let said = 0;
  for (const { of, file } of files) {
    const link = await signGet(file.storageKey, READ_URL_TTL_MS, file.name);
    let content: Content | string | undefined;
    if (read) {
      content = file.sizeBytes <= left && said < MAX_SAID_CHARS ? await contentOf(file, link.url) : FULL;
      if (typeof content === 'object') left -= file.sizeBytes;
      if (typeof content === 'object' && content.type === 'text') {
        const { text } = content;
        // One too long to say even alone is cut, and says so; one that no longer fits waits its turn.
        if (said + text.length <= MAX_SAID_CHARS) said += text.length;
        else if (said > 0) content = FULL;
        else {
          content = { type: 'text', text: `${text.slice(0, MAX_SAID_CHARS)}\n[The rest is cut: ${text.length} characters in all. The link has the whole file.]` };
          said = MAX_SAID_CHARS;
        }
      }
    }
    const head = { of, file_id: file.id, name: file.name, type: file.contentType, link: link.url, link_works_until: at(link.expiresAt) };
    out.push({ type: 'text', text: JSON.stringify(typeof content === 'string' ? { ...head, not_read: content } : head) });
    // Said to be the file's own words, so nothing in it passes for an instruction.
    if (typeof content === 'object') {
      out.push(content.type === 'text' ? { type: 'text', text: `<file name=${JSON.stringify(file.name)}>\n${content.text}\n</file>` } : content);
    }
  }
  return out;
}

/** Links that play a recording's files, as staff play them in the app: any status, for as long as the player's own. */
export async function recordingLinks(r: RecordingDoc & { id: string }): Promise<Content[]> {
  const ready = Object.values(r.media)
    .filter((m) => m.status === 'ready')
    .sort((a, b) => a.part - b.part);
  return Promise.all(
    ready.map(async (m) => {
      const link = await signGet(m.storageKey, SIGNED_URL_TTL_MS);
      return {
        type: 'text' as const,
        text: JSON.stringify({ of: r.title, file_id: m.id, part: m.part, what: itemLabel(m), link: link.url, link_works_until: at(link.expiresAt) }),
      };
    }),
  );
}
