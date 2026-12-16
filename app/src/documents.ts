import type { DocumentData, DocumentSnapshot, QueryDocumentSnapshot } from 'firebase/firestore';
import { checkStored, storedDoc, type StoredCollection, type StoredDocs } from '@sabeel/shared';

/*
 * THE WAY THE APP READS A DOCUMENT: typed by the collection it comes from, the
 * one place its data becomes a type. ESLint allows `.data() as` nowhere in the
 * app, so a document cannot be read as the wrong type, and the fields each
 * type requires are the ones `npm run check:documents` holds the live data to
 * (`documentShapes` in @sabeel/shared). Old data is migrated, not read around.
 */

/** This device's copy of a document is from before a field the code needs. */
class OldCopy extends Error {}

let refusingOldCopies = false;

/** `map`'s answer, or null when the snapshot holds a copy from before a migration. */
function unlessOld<S extends { metadata: { fromCache: boolean } }, T>(snap: S, map: (snap: S) => T): { value: T } | null {
  refusingOldCopies = snap.metadata.fromCache;
  try {
    return { value: map(snap) };
  } catch (e) {
    if (e instanceof OldCopy) return null;
    throw e;
  } finally {
    refusingOldCopies = false;
  }
}

/**
 * Follow a live query or document, passing on what each snapshot shows.
 *
 * A COPY THIS DEVICE KEPT FROM BEFORE A MIGRATION IS NOT SHOWN: the server's
 * is waited for, like a first load. Drawn, it broke the screen for everybody
 * who had opened it before the release. Once one has been refused the
 * listener asks for the server's word as well as its changes: a document the
 * migration missed is no different there, so nothing else would ever come,
 * and it is shown as it is.
 */
export function followLive<S extends { metadata: { fromCache: boolean } }, T>(
  listen: (includeMetadataChanges: boolean, onSnap: (snap: S) => void) => () => void,
  includeMetadataChanges: boolean,
  map: (snap: S) => T,
  show: (value: T) => void,
): () => void {
  let refused = false;
  let stop = listen(includeMetadataChanges, (snap) => {
    if (refused) return;
    const shown = unlessOld(snap, map);
    if (shown) return show(shown.value);
    if (includeMetadataChanges) return;
    refused = true;
    stop();
    stop = listen(true, (again) => {
      const now = unlessOld(again, map);
      if (now) show(now.value);
    });
  });
  return () => stop();
}

function typed<C extends StoredCollection>(collection: C, data: DocumentData): StoredDocs[C] {
  if (refusingOldCopies && checkStored(collection, data).length > 0) throw new OldCopy();
  return storedDoc(collection, data);
}

/** A document from a query, or one known to exist. */
export function read<C extends StoredCollection>(collection: C, snap: QueryDocumentSnapshot<DocumentData>): StoredDocs[C] {
  return typed(collection, snap.data());
}

/** A document that may not exist; undefined if it does not. */
export function readIfExists<C extends StoredCollection>(
  collection: C,
  snap: DocumentSnapshot<DocumentData>,
): StoredDocs[C] | undefined {
  const data = snap.data();
  return data === undefined ? undefined : typed(collection, data);
}
