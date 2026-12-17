import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CompletionDoc } from '@sabeel/shared';

/**
 * When a completion change says it was made. The rules refuse one older than
 * the state it replaces (`completions` in firestore.rules), and a refusal is
 * final: the change is dropped and the student's tap is undone.
 */
const persist = vi.hoisted(() => vi.fn<(state: CompletionDoc) => Promise<void>>(async () => {}));
vi.mock('./completionOutbox', () => ({ persistCompletionState: persist, usePendingCompletions: vi.fn() }));
vi.mock('./liveQuery', () => ({ useLiveQuery: vi.fn(), useLiveDocState: vi.fn() }));
vi.mock('./firebase', () => ({ db: {} }));
vi.mock('firebase/firestore', () => ({ addDoc: vi.fn(async () => {}), collection: vi.fn() }));

const { setCompleted } = await import('./completion');

const NOW = 1_800_000_000_000;
async function written(completed: boolean, previous: number | null): Promise<CompletionDoc> {
  vi.spyOn(Date, 'now').mockReturnValue(NOW);
  await setCompleted('stu-1', 'rec-1', 'course-1', completed, previous);
  return persist.mock.lastCall![0];
}

describe('setCompleted', () => {
  afterEach(() => vi.restoreAllMocks());

  it('is stamped with the time it was made', async () => {
    expect(await written(true, null)).toMatchObject({ completed: true, completedAt: NOW, updatedAt: NOW });
    expect(await written(false, NOW - 60_000)).toMatchObject({ completed: false, completedAt: null, updatedAt: NOW });
  });

  it('comes after the state it replaces, written by a device whose clock was ahead', async () => {
    const ahead = NOW + 3_600_000;
    expect(await written(false, ahead)).toMatchObject({ completed: false, updatedAt: ahead + 1 });
    // The ledger's date stays the student's own.
    expect(await written(true, ahead)).toMatchObject({ completedAt: NOW, updatedAt: ahead + 1 });
  });
});
