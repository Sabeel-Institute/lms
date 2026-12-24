import { FIREBASE_PROJECT_ID } from './constants';

// Firebase WEB APP client config — NOT a secret (it ships in every client bundle).
// From Firebase console → Project settings → Your apps → Web app ("Sabeel LMS
// web"), or `firebase apps:sdkconfig WEB <appId>`.
//
// Here rather than in the app because the MCP server's sign-in page
// (functions/src/mcpSignIn.ts) signs people in with it too.
//
// Under EXPO_PUBLIC_USE_EMULATORS=1, the app's firebase.ts overrides projectId to the demo
// project and the bucket to the emulator's, so a dev/emulator bundle never
// touches the real values.
//
// `authDomain` must be the HOSTING domain (<project>.web.app), not the
// console-supplied firebaseapp.com. Hosting serves /__/auth/* itself, keeping
// the sign-in redirect same-origin — required in storage-partitioned in-app
// webviews, where the cross-domain helper dies with "missing initial state"
// (docs/DEPLOY.md). Both domains are authorized for sign-in, so it can be
// switched back without console work if it ever needs to be.
//
// No `storageBucket`: media is not in Firebase. It lives in Cloudflare R2 and
// the app only ever sees URLs the server signed (docs/plans/MEDIA-ON-CLOUDFLARE.md).
export const FIREBASE_WEB_CONFIG = {
  apiKey: 'AIzaSyC6N2JTrBAwLQ9zpwLdoAbQNt0nrOunwQQ',
  authDomain: `${FIREBASE_PROJECT_ID}.web.app`,
  projectId: FIREBASE_PROJECT_ID,
  messagingSenderId: '226338267845',
  appId: '1:226338267845:web:2e285dbdf341e54bcac6ac',
};
