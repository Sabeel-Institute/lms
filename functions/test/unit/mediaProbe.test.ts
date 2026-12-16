import { describe, expect, it, vi } from 'vitest';

vi.mock('../../src/mediaStore', () => ({ readRange: vi.fn() }));

import { readRange } from '../../src/mediaStore';
import { UnreadableMedia, probeObject } from '../../src/mediaProbe';

/**
 * A STORED OBJECT THAT COULD NOT BE READ IS NOT AN UNREADABLE FILE.
 *
 * A refused or timed-out bucket read was caught with the parser's own errors
 * and reported as `UnreadableMedia`, so callers refused and deleted a file
 * they had never looked at. Storage failures must reach the caller as
 * themselves, so a retry can succeed; bytes the parser actually rejects remain
 * unreadable media.
 */
describe('probing a stored object', () => {
  it('keeps a failed bucket read distinct from unreadable media', async () => {
    vi.mocked(readRange).mockRejectedValue(new Error('R2: 503 Service Unavailable'));
    const outcome = await probeObject('media/k', 100).catch((e: unknown) => e);
    expect(outcome).toBeInstanceOf(Error);
    expect(outcome).not.toBeInstanceOf(UnreadableMedia);
    expect((outcome as Error).message).toBe('R2: 503 Service Unavailable');
  });

  it('still calls bytes the parser rejects unreadable media', async () => {
    const junk = new Uint8Array(4096).fill(7);
    vi.mocked(readRange).mockImplementation(async (_key, first, last) => junk.subarray(first, last + 1));
    await expect(probeObject('media/k', junk.length)).rejects.toBeInstanceOf(UnreadableMedia);
  });
});
