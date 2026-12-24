import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import { COLLECTIONS, type StaffUserDoc, type TokenClaims } from '@sabeel/shared';

/** The staff member an assistant is reading for. */
export interface Reader {
  uid: string;
  name: string;
  email: string;
  admin: boolean;
}

export const MCP_ACCESS_MESSAGE = 'Only approved teachers and administrators can connect an assistant to the LMS.';

/**
 * The person behind `uid` if they may use the MCP server now, or null: an
 * active manager or admin, by their live Auth record AND their staff record,
 * the two things `isStaff()` in firestore.rules asks. Read on every request
 * rather than trusted from the token, so disabling somebody ends their
 * assistant's access with the next call. Switched on again, it works again,
 * as in Kanban. A student never passes.
 */
export async function staffReader(uid: string): Promise<Reader | null> {
  const [user, record] = await Promise.all([
    getAuth()
      .getUser(uid)
      .catch((e: unknown) => {
        if ((e as { code?: string }).code === 'auth/user-not-found') return null;
        throw e;
      }),
    getFirestore().collection(COLLECTIONS.staffUsers).doc(uid).get(),
  ]);
  const claims = (user?.customClaims ?? {}) as TokenClaims;
  const staff = record.data() as StaffUserDoc | undefined;
  if (!user || user.disabled || !staff) return null;
  if (claims.status !== 'active' || (claims.role !== 'manager' && claims.role !== 'admin')) return null;
  if (staff.status !== 'active' || staff.role !== claims.role) return null;
  return { uid, name: staff.displayName, email: staff.email ?? '', admin: claims.role === 'admin' };
}
