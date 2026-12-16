import { AppState, Platform } from 'react-native';
import { onSnapshotsInSync } from 'firebase/firestore';
import { db } from './firebase';
import { drainProgressJournal } from './playback';
import { drainCompletionOutbox } from './completionOutbox';

/**
 * Replay what this device saved while the server was unreachable: offline
 * completion writes (native's AsyncStorage outbox) and listening kept by the
 * progress journal. Started once the signed-in student is usable, not only
 * from the Home screen — a notification deep link may never mount Home.
 *
 * Triggers: launch/sign-in, the app returning to the foreground, the browser
 * coming back online, a Firestore sync pass, and a slow retry while signed in
 * (native has no connectivity event, and a queue that joins the network while
 * the app stays open would otherwise wait for a restart).
 */
let running = false;
let lastRun = 0;

function replaySavedWork(uid: string): void {
  const now = Date.now();
  if (running || now - lastRun < 2_000) return;
  running = true;
  lastRun = now;
  void Promise.allSettled([drainCompletionOutbox(uid), drainProgressJournal(uid)]).finally(() => {
    running = false;
  });
}

export function startOfflineReplay(uid: string): () => void {
  const replay = () => replaySavedWork(uid);
  replay();
  const foreground = AppState.addEventListener('change', (next) => {
    if (next === 'active') replay();
  });
  const online = () => replay();
  if (Platform.OS === 'web' && typeof window !== 'undefined') window.addEventListener('online', online);
  const unsubSync = onSnapshotsInSync(db, online);
  const timer = setInterval(replay, 30_000);
  return () => {
    foreground.remove();
    if (Platform.OS === 'web' && typeof window !== 'undefined') window.removeEventListener('online', online);
    unsubSync();
    clearInterval(timer);
  };
}
