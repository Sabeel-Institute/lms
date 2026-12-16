import { HttpsError } from 'firebase-functions/v2/https';
import { getFirestore } from 'firebase-admin/firestore';
import {
  COLLECTIONS,
  MAX_HANDOUT_BODY,
  MAX_HANDOUT_TITLE,
  normalizeMarkdown,
  type CourseDoc,
  type HandoutDoc,
} from '@sabeel/shared';
import { auditedCall } from './audited';
import { adoptHeldFiles, isSameForm, letGo, reservedFormOf, type ReservedForm } from './attachments';
import { requireCourseScope } from './guards';
import { MEDIA_WRITE_SECRETS } from './mediaStore';
import { PUSH_SECRETS } from './messaging';
import { notifyHandoutPosted } from './notifyHandout';
import { reportError } from './sentry';

/**
 * Handouts: text, files or both that a teacher posts to a class
 * (`HandoutDoc`). Their files are `attachments.ts`'s, the same as an
 * assignment's. There is no draft: a handout saved is a handout posted.
 */

const db = () => getFirestore();
const ref = (id: string) => db().collection(COLLECTIONS.handouts).doc(id);

interface HandoutFields {
  title: string;
  body: string;
}

function text(v: unknown, name: string, max: number): string {
  if (typeof v !== 'string') throw new HttpsError('invalid-argument', `${name} is required.`);
  const t = v.trim();
  if (t.length > max) throw new HttpsError('invalid-argument', `${name} is too long (${max} characters at most).`);
  return t;
}

function validateHandout(data: unknown): HandoutFields {
  const d = (data ?? {}) as Record<string, unknown>;
  const title = text(d.title, 'A title', MAX_HANDOUT_TITLE);
  if (!title) throw new HttpsError('invalid-argument', 'A title is required.');
  return { title, body: normalizeMarkdown(text(d.body, 'The text', MAX_HANDOUT_BODY)).trim() };
}

function idOf(v: unknown, name: string): string {
  if (typeof v !== 'string' || !v || v.length > 200) throw new HttpsError('invalid-argument', `${name} is required.`);
  return v;
}

async function readHandout(id: string): Promise<HandoutDoc> {
  const snap = await ref(id).get();
  if (!snap.exists) throw new HttpsError('not-found', 'No such handout.');
  return snap.data() as HandoutDoc;
}

const EMPTY = 'A handout needs some text or a file.';

async function createHandoutRecord(callerUid: string, courseId: string, fields: HandoutFields, form?: ReservedForm) {
  const handout = form ? ref(form.id) : db().collection(COLLECTIONS.handouts).doc();
  let created = false;
  await db().runTransaction(async (tx) => {
    created = false;
    const [existing, courseSnap] = await tx.getAll(handout, db().collection(COLLECTIONS.courses).doc(courseId));
    if (!courseSnap.exists) throw new HttpsError('not-found', 'No such course.');
    const course = courseSnap.data() as CourseDoc;
    if (!course.effectiveActive) throw new HttpsError('failed-precondition', 'This course is archived.');
    // POSTED ALREADY, BY THIS FORM: the answer to its first Post was lost.
    // Only the same class and the same words are a replay; anything else is
    // someone else's handout or an edit since, never overwritten unseen.
    if (existing.exists) {
      const posted = existing.data() as HandoutDoc;
      if (!isSameForm(posted, form, callerUid, courseId)) throw new HttpsError('already-exists', 'That handout is already posted.');
      if (!fields.body && Object.keys(posted.files).length === 0) throw new HttpsError('invalid-argument', EMPTY);
      if (posted.title !== fields.title || posted.body !== fields.body) {
        throw new HttpsError('failed-precondition', 'This handout was changed while your Post was on its way. Open it again to see it.');
      }
      return;
    }
    const held = await adoptHeldFiles(tx, { kind: 'handout', id: handout.id }, form, callerUid, courseId);
    if (!fields.body && Object.keys(held.files).length === 0) throw new HttpsError('invalid-argument', EMPTY);
    const now = Date.now();
    const doc: HandoutDoc = {
      courseId,
      cohortId: course.cohortId,
      ...fields,
      files: held.files,
      createdAt: now,
      createdBy: callerUid,
      updatedAt: now,
    };
    tx.set(handout, doc);
    held.taken(tx);
    created = true;
  });
  return { id: handout.id, created };
}

export const createHandout = auditedCall(
  'createHandout',
  async (req, audit) => {
    const d = (req.data ?? {}) as Record<string, unknown>;
    const courseId = idOf(d.courseId, 'courseId');
    const uid = await requireCourseScope(req, courseId);
    const fields = validateHandout(d);
    audit.courseId = courseId;
    const res = await createHandoutRecord(uid, courseId, fields, reservedFormOf(d));
    audit.targets = { handoutId: res.id };
    audit.detail = { title: fields.title };
    audit.noop = !res.created;
    // Only on the post that created it. A retried Post whose first answer was
    // lost is already posted; notifying again would tell students who joined
    // since (or a newly registered device) about an old handout.
    if (res.created) {
      await notifyHandoutPosted(db(), res.id).catch((e: unknown) => reportError(e, { source: 'notifyHandoutPosted' }));
    }
    return { id: res.id };
  },
  PUSH_SECRETS,
);

/**
 * Change a handout's words. `ifUnchanged` is what the form was opened with: a
 * colleague's edit since is refused, never overwritten unseen. Nobody is told
 * of an edit; a student finds it changed.
 */
async function updateHandoutRecord(id: string, fields: HandoutFields, ifUnchanged: HandoutFields) {
  return db().runTransaction(async (tx) => {
    const snap = await tx.get(ref(id));
    if (!snap.exists) throw new HttpsError('not-found', 'No such handout.');
    const current = snap.data() as HandoutDoc;
    const course = (await tx.get(db().collection(COLLECTIONS.courses).doc(current.courseId))).data() as CourseDoc;
    if (!course.effectiveActive) throw new HttpsError('failed-precondition', 'This course is archived.');
    const alreadySaved = current.title === fields.title && current.body === fields.body;
    if (!alreadySaved && (current.title !== ifUnchanged.title || current.body !== ifUnchanged.body)) {
      throw new HttpsError(
        'failed-precondition',
        'Someone else changed this handout while you were editing it. Your changes are not saved; open it again to see theirs.',
      );
    }
    if (!fields.body && Object.keys(current.files).length === 0) throw new HttpsError('invalid-argument', EMPTY);
    const changed = (['title', 'body'] as const).filter((k) => fields[k] !== current[k]);
    if (changed.length) tx.update(ref(id), { ...fields, updatedAt: Date.now() });
    return changed;
  });
}

export const updateHandout = auditedCall('updateHandout', async (req, audit) => {
  const d = (req.data ?? {}) as Record<string, unknown>;
  const id = idOf(d.handoutId, 'handoutId');
  const { courseId } = await readHandout(id);
  await requireCourseScope(req, courseId);
  audit.courseId = courseId;
  audit.targets = { handoutId: id };
  const changed = await updateHandoutRecord(id, validateHandout(d), validateHandout(d.ifUnchanged));
  audit.detail = { changed: changed.join(', ') };
  audit.noop = changed.length === 0;
  return { id };
});

/**
 * Delete a handout and its files: a teacher's, because nothing a student did
 * hangs off it. The files it has are read as it goes, so one confirmed at the
 * same moment is either among them or refused. A file still on its way in
 * keeps its upload record, so the daily sweep finds its bytes.
 */
async function deleteHandoutRecord(id: string): Promise<{ title: string; files: number }> {
  const { title, files, clear } = await db().runTransaction(async (tx) => {
    const handout = (await tx.get(ref(id))).data() as HandoutDoc | undefined;
    if (!handout) throw new HttpsError('not-found', 'No such handout.');
    const held = Object.values(handout.files);
    tx.delete(ref(id));
    return { title: handout.title, files: held.length, clear: letGo(tx, handout.courseId, held) };
  });
  await clear();
  return { title, files };
}

export const deleteHandout = auditedCall(
  'deleteHandout',
  async (req, audit) => {
    const id = idOf((req.data as { handoutId?: unknown } | null)?.handoutId, 'handoutId');
    const { courseId } = await readHandout(id);
    await requireCourseScope(req, courseId);
    audit.courseId = courseId;
    audit.targets = { handoutId: id };
    const res = await deleteHandoutRecord(id);
    audit.detail = { title: res.title, files: res.files };
    return { id };
  },
  MEDIA_WRITE_SECRETS,
);
