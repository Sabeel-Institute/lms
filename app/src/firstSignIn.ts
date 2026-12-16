import { httpsCallable } from 'firebase/functions';
import { functions } from './firebase';

/**
 * Record the student's first sign-in, after sign-in and off the auth blocking
 * path. Best-effort: the server is idempotent, and a miss is recorded next launch.
 */
export const recordFirstSignIn = () =>
  httpsCallable(functions, 'recordFirstSignIn')({}).then(() => undefined);
