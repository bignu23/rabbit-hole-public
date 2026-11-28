import { useEffect, useState } from 'preact/hooks';

/**
 * One shared audio element for the whole feed: starting a sound stops the previous one.
 * Audio is streamed from the publisher's own URL (standard podcast practice), never re-hosted.
 */
type State = { playingId: number | null; failedIds: Set<number> };

const audio = typeof Audio !== 'undefined' ? new Audio() : null;
let state: State = { playingId: null, failedIds: new Set() };
/** Set while switching tracks: the old track's `pause` event must not clear the new one. */
let switching = false;
const listeners = new Set<(s: State) => void>();

function emit(next: Partial<State>) {
  state = { ...state, ...next };
  for (const l of listeners) l(state);
}

function fail(id: number) {
  switching = false;
  const failed = new Set(state.failedIds);
  failed.add(id);
  emit({ playingId: state.playingId === id ? null : state.playingId, failedIds: failed });
}

if (audio) {
  audio.preload = 'none';
  audio.addEventListener('playing', () => {
    switching = false;
  });
  audio.addEventListener('ended', () => emit({ playingId: null }));
  audio.addEventListener('pause', () => {
    if (!switching) emit({ playingId: null });
  });
  audio.addEventListener('error', () => {
    if (state.playingId !== null) fail(state.playingId);
  });
}

export function toggle(id: number, url: string): void {
  if (!audio) return;
  if (state.playingId === id) {
    // An explicit pause always wins, even if the track hasn't reported 'playing' yet.
    switching = false;
    audio.pause();
    emit({ playingId: null });
    return;
  }
  switching = state.playingId !== null;
  audio.src = url;
  emit({ playingId: id });
  audio.play().catch((err: unknown) => {
    // Switching tracks aborts the previous play() — that is not a failure of either track.
    if ((err as { name?: string })?.name === 'AbortError' || state.playingId !== id) return;
    fail(id);
  });
}

export function useAudio(id: number): { playing: boolean; failed: boolean } {
  const [s, setS] = useState(state);
  useEffect(() => {
    listeners.add(setS);
    return () => {
      listeners.delete(setS);
    };
  }, []);
  return { playing: s.playingId === id, failed: s.failedIds.has(id) };
}

export function stopAudio(): void {
  audio?.pause();
}
