import { FieldValue, getFirestore, type Transaction } from 'firebase-admin/firestore';
import { COLLECTIONS, type EnrollmentDoc } from '@sabeel/shared';

/**
 * THE CLASSES A STUDENT IS IN NOW, kept on their own record
 * (`StudentDoc.classes`: each class's id and name). Every staff member sees
 * them, and no rule could let a teacher read a colleague's enrolments or
 * class to find out.
 *
 * A copy, so it is written only where what it copies changes: an enrolment
 * made, ended or restored; a class renamed or deleted. A class too large for
 * one transaction's writes copies across chunked transactions, each reading
 * the enrolment and current class name it writes from.
 */
const students = () => getFirestore().collection(COLLECTIONS.students);

export function noteInClass(tx: Transaction, studentUid: string, courseId: string, name: string): void {
  tx.update(students().doc(studentUid), { [`classes.${courseId}`]: name });
}

export function noteOutOfClass(tx: Transaction, studentUid: string, courseId: string): void {
  tx.update(students().doc(studentUid), { [`classes.${courseId}`]: FieldValue.delete() });
}

/** A class's active enrolments, read for a transaction that will write to each student's record. */
export async function studentsInClass(tx: Transaction, courseId: string): Promise<string[]> {
  const enrolled = await tx.get(
    getFirestore().collection(COLLECTIONS.enrollments).where('courseId', '==', courseId).where('active', '==', true),
  );
  return enrolled.docs.map((d) => (d.data() as EnrollmentDoc).studentUid);
}
