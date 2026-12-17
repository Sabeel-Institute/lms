import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PlayerEvents } from './playerTypes';

/** The browser's media element, as far as the player touches it. */
class FakeElement extends EventTarget {
  src = '';
  currentTime = 0;
  playbackRate = 1;
  readyState = 4;
  error: { code: number } | null = null;
  refuse: Error | null = null;
  play(): Promise<void> {
    this.dispatchEvent(new Event('play'));
    return this.refuse ? Promise.reject(this.refuse) : Promise.resolve();
  }
  pause(): void {}
  setAttribute(): void {}
  removeAttribute(): void {}
  load(): void {}
  remove(): void {}
}

const named = (name: string, message: string) => Object.assign(new Error(message), { name });

let el: FakeElement;
beforeEach(() => {
  el = new FakeElement();
  vi.stubGlobal('document', { createElement: () => el });
  vi.stubGlobal('navigator', {});
});
afterEach(() => vi.unstubAllGlobals());

async function playRefusedWith(reason: Error) {
  const { createPlayer } = await import('./player.web');
  const events = {
    onProgress: vi.fn(),
    onEnded: vi.fn(),
    onError: vi.fn(),
    onPlayingChanged: vi.fn(),
    onBuffering: vi.fn(),
    onRemoteSkip: vi.fn(),
    onRemoteSeek: vi.fn(),
  } satisfies PlayerEvents;
  const player = createPlayer(events);
  el.refuse = reason;
  player.play();
  await new Promise((r) => setTimeout(r));
  return events;
}

it('a play the browser refused is a pause, not a fault of a file that loaded', async () => {
  const events = await playRefusedWith(named('NotAllowedError', 'play() failed: no user gesture'));
  expect(events.onPlayingChanged).toHaveBeenLastCalledWith(false);
  expect(events.onError).not.toHaveBeenCalled();
});

it('a play that failed for want of a source says so', async () => {
  const events = await playRefusedWith(named('NotSupportedError', 'no supported source'));
  expect(events.onPlayingChanged).toHaveBeenLastCalledWith(false);
  expect(events.onError).toHaveBeenCalledWith('no supported source');
});
