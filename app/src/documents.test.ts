import { describe, expect, it } from 'vitest';
import type { QueryDocumentSnapshot } from 'firebase/firestore';
import { followLive, read } from './documents';

/*
 * The first visit after a release that gives every student a new field. The
 * browser still holds the copies it kept last week and shows them first.
 */
const now = { displayName: 'Aminah', email: 'aminah@example.com', role: 'student', status: 'active', createdAt: 1, createdBy: 'admin', classes: { c: 'Hikam' } };
const { classes: _, ...before } = now;
const snapshot = (fromCache: boolean, docs: object[]) => ({ metadata: { fromCache }, docs: docs.map((d) => ({ data: () => d }) as unknown as QueryDocumentSnapshot) });
type Snap = ReturnType<typeof snapshot>;
const names = (snap: Snap) => snap.docs.map((d) => Object.keys(read('students', d)).includes('classes')).join();

/** What the screen is shown, as Firestore answers: a server's copy that is no different is told only to a listener that asked for it. */
function opened(kept: object[], onServer: object[]) {
  const shown: string[] = [];
  let open = 0;
  let current: ((confirm: boolean) => void) | undefined;
  const stop = followLive<Snap, string>(
    (metadata, onSnap) => {
      open += 1;
      const same = JSON.stringify(kept) === JSON.stringify(onServer);
      current = (confirm) => {
        if (!confirm) onSnap(snapshot(true, kept));
        else if (!same || metadata) onSnap(snapshot(false, onServer));
      };
      return () => {
        open -= 1;
      };
    },
    false,
    names,
    (v) => shown.push(v),
  );
  current!(false);
  const fromDevice = [...shown];
  current!(false);
  current!(true);
  stop();
  return { fromDevice, last: shown.at(-1), open };
}

describe('a list this device kept from before a migration', () => {
  it('is not drawn, and the server’s is', () => {
    expect(opened([now, before], [now, now])).toEqual({ fromDevice: [], last: 'true,true', open: 0 });
  });
  it('is drawn at once when its copies are of today', () => {
    expect(opened([now], [now]).fromDevice).toEqual(['true']);
  });
  // A page that waited for a change that never comes said "Checking…" for ever.
  it('does not keep the screen waiting when the server’s has no such field either', () => {
    expect(opened([before], [before])).toEqual({ fromDevice: [], last: 'false', open: 0 });
  });
});
