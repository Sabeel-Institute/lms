/**
 * Signing an AI assistant in to the MCP server. The sign-in itself is
 * app-kit's (`docs/DESIGN-ASSISTANT-SIGN-IN.md` there), shared with Kanban;
 * this is what is the LMS's own: its words, who may connect, its database.
 */
import { assistantSignIn } from '@sabeel-institute/app-kit/assistant-sign-in';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import { ALLOWED_EMAIL_DOMAIN, APP_NAME, FIREBASE_WEB_CONFIG } from '@sabeel/shared';
import { isEmulatorProject } from './env';
import { MCP_ACCESS_MESSAGE, staffReader } from './mcpAccess';

export const signIn = assistantSignIn({
  name: APP_NAME,
  scope: 'lms.read',
  words: {
    heading: 'Connect your assistant to the LMS',
    noun: 'assistant',
    asks: `is asking to read ${APP_NAME} as you: courses, students, attendance, recordings, assignments, grades and handouts. It can change nothing.`,
    notes: [
      'Continue only if you started this from your own assistant. What it reads, students’ names and work included, goes to that assistant.',
      `${MCP_ACCESS_MESSAGE} Sign in with your ${ALLOWED_EMAIL_DOMAIN} Google account.`,
    ],
    power: 'read every student’s record as you',
  },
  firebase: FIREBASE_WEB_CONFIG,
  emailDomain: ALLOWED_EMAIL_DOMAIN,
  authEmulatorPort: isEmulatorProject() ? process.env.FIREBASE_AUTH_EMULATOR_HOST?.split(':')[1] : undefined,
  db: () => getFirestore(),
  verify: async (idToken) => (await getAuth().verifyIdToken(idToken, true)).uid,
  refusal: async (uid) => ((await staffReader(uid)) ? null : MCP_ACCESS_MESSAGE),
});
