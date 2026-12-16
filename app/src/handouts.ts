import { collection, doc, query, where } from 'firebase/firestore';
import { httpsCallable } from 'firebase/functions';
import { COLLECTIONS, type HandoutDoc } from '@sabeel/shared';
import { db, functions } from './firebase';
import { read } from './documents';
import { useLiveDocState, useLiveQuery } from './liveQuery';

export interface HandoutRow extends HandoutDoc {
  id: string;
}

/** A class's handouts, newest first; `null` until they arrive, or with no class asked for. */
export function useClassHandoutsState(courseId: string | null): HandoutRow[] | null {
  return useLiveQuery<HandoutRow[] | null>(
    () => (courseId ? query(collection(db, COLLECTIONS.handouts), where('courseId', '==', courseId)) : null),
    [courseId],
    {
      label: 'classHandouts',
      map: (snap) => snap.docs.map((d) => ({ id: d.id, ...read('handouts', d) })).sort((a, b) => b.createdAt - a.createdAt),
      empty: null,
      // A class archived while this device was away: its own copy of the class
      // still says it runs, until the server's arrives and the tab goes.
      expectDenial: () => true,
    },
  );
}

/** One handout, live. A refusal is an answer: deleted, or the class left or archived. */
export function useHandoutState(id: string | null) {
  return useLiveDocState<HandoutRow | null>(() => (id ? doc(db, COLLECTIONS.handouts, id) : null), [id], {
    label: 'handout',
    map: (snap) => ({ id: snap.id, ...read('handouts', snap) }),
    empty: null,
    denialIsAnswer: true,
  });
}

const call = <In, Out>(name: string) => (input: In) => httpsCallable<In, Out>(functions, name)(input).then((r) => r.data);

export interface HandoutInput {
  title: string;
  body: string;
}

export const createHandout = call<HandoutInput & { courseId: string; id: string; held: string[] }, { id: string }>('createHandout');
export const updateHandout = call<HandoutInput & { handoutId: string; ifUnchanged: HandoutInput }, { id: string }>('updateHandout');
export const deleteHandout = call<{ handoutId: string }, unknown>('deleteHandout');
