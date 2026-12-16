/**
 * The classes each student is in now, from their active enrolments: what
 * `functions/src/currentClasses.ts` keeps on `students/{uid}.classes`. For
 * whatever writes enrolments without the callables, the seeds and the
 * one-off backfill, so they state it one way.
 */
export function classesByStudent(enrollments, courseNames) {
  const out = new Map();
  for (const e of enrollments) {
    const name = courseNames.get(e.courseId);
    if (!e.active || name === undefined) continue;
    out.set(e.studentUid, { ...out.get(e.studentUid), [e.courseId]: name });
  }
  return out;
}

/** The same, written for every student of a seeded world (Admin SDK). */
export async function writeStudentClasses(db) {
  const [students, enrollments, courses] = await Promise.all(['students', 'enrollments', 'courses'].map((c) => db.collection(c).get()));
  const classes = classesByStudent(
    enrollments.docs.map((d) => d.data()),
    new Map(courses.docs.map((d) => [d.id, d.data().name])),
  );
  for (const s of students.docs) await s.ref.update({ classes: classes.get(s.id) ?? {} });
}
