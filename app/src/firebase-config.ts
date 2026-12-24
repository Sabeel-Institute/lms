/** The Firebase web app's own settings (`packages/shared/src/firebaseWeb.ts`). */
export { FIREBASE_WEB_CONFIG as firebaseConfig } from '@sabeel/shared';

/**
 * The WEB OAuth client id (client_type: 3) from google-services.json, used by
 * the native Google Sign-In SDK.
 *
 * It must be the *web* client id even on Android — passing the Android one is a
 * classic source of the opaque DEVELOPER_ERROR. Only used by the native seam;
 * the emulator dev sign-in path never reads it.
 */
export { GOOGLE_WEB_CLIENT_ID as WEB_CLIENT_ID } from '@sabeel/shared';

/**
 * The WEB PUSH public key (VAPID), from Firebase console → Project settings →
 * Cloud Messaging → Web configuration → "Generate key pair".
 *
 * Not a secret, in the same way `apiKey` above is not: it is the PUBLIC half of
 * the pair, and shipping it in every client bundle is precisely its job — the
 * browser needs it to subscribe. The private half never leaves Google.
 *
 * An empty value is still handled: `push.web.ts` returns no token and the
 * settings screen says the device cannot receive push, rather than throwing on
 * load. That is the state a fresh clone of a different project would be in.
 */
export const VAPID_PUBLIC_KEY =
  'BOpTic6Jgp0JHp363pNy5Bv21P1lYJYbDdIPiIfjfraBU--b-1YQ1cEZJQVWnDDEpAMS1LUcJfOVT9RCZZ2HEj0';
