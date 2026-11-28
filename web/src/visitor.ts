import { useEffect, useState } from 'preact/hooks';
import type { FeedCard } from '../../src/feed/types.ts';

/**
 * Client side of the anonymous visitor: saved items, "not for me", and seen tracking.
 * The server identifies this browser by a random first-party cookie; nothing else.
 */

const json = (method: string, url: string, body?: unknown) =>
  fetch(url, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: 'same-origin',
  }).then((r) => {
    if (!r.ok) throw new Error(`${method} ${url} → ${r.status}`);
    return r.json();
  });

/* ── Short status messages (failures must not be silent) ── */

let toast: string | null = null;
let toastTimer: ReturnType<typeof setTimeout> | undefined;
const toastListeners = new Set<(t: string | null) => void>();
export function showToast(message: string): void {
  toast = message;
  toastListeners.forEach((l) => l(toast));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast = null;
    toastListeners.forEach((l) => l(toast));
  }, 4000);
}
export function useToast(): string | null {
  const [t, setT] = useState(toast);
  useEffect(() => {
    toastListeners.add(setT);
    return () => {
      toastListeners.delete(setT);
    };
  }, []);
  return t;
}

/* ── Saved items: a tiny shared store ── */

let saved = new Set<number>();
const savedListeners = new Set<() => void>();
const notifySaved = () => savedListeners.forEach((l) => l());

export async function loadSaves(): Promise<FeedCard[]> {
  const { items } = (await json('GET', '/api/saves')) as { items: FeedCard[] };
  saved = new Set(items.map((i) => i.id));
  notifySaved();
  return items;
}

export function useSaved(id?: number): { isSaved: boolean; count: number } {
  const [, force] = useState(0);
  useEffect(() => {
    const l = () => force((n) => n + 1);
    savedListeners.add(l);
    return () => {
      savedListeners.delete(l);
    };
  }, []);
  return { isSaved: id !== undefined && saved.has(id), count: saved.size };
}

/** Optimistic toggle; rolls back if the server refuses. */
export async function toggleSave(id: number): Promise<void> {
  const wasSaved = saved.has(id);
  if (wasSaved) saved.delete(id);
  else saved.add(id);
  notifySaved();
  try {
    if (wasSaved) await json('DELETE', `/api/saves/${id}`);
    else await json('POST', '/api/saves', { id });
  } catch {
    if (wasSaved) saved.add(id);
    else saved.delete(id);
    notifySaved();
    showToast(
      wasSaved
        ? 'Couldn’t remove that from Saved. Please try again.'
        : 'Couldn’t save that. Please try again.',
    );
  }
}

export function resetSaved(): void {
  saved = new Set();
  notifySaved();
}

/* ── Not for me ── */

export const dismiss = (id: number) => json('POST', '/api/dismissed', { id });
export const undismiss = (id: number) => json('DELETE', `/api/dismissed/${id}`);

/* ── History ── */

export interface Counts {
  seen: number;
  dismissed: number;
  saved: number;
}
export const fetchCounts = () => json('GET', '/api/me') as Promise<Counts>;
export const clearHistory = () => json('DELETE', '/api/history');
export const deleteEverything = () => json('DELETE', '/api/me');

/* ── Seen tracking: ≥ 50% of a card visible for ≥ 1 s ── */

const SEEN_AFTER_MS = 1000;
const FLUSH_EVERY_MS = 4000;
const pending = new Set<number>();
const reported = new Set<number>();
const timers = new Map<Element, ReturnType<typeof setTimeout>>();
const ids = new WeakMap<Element, number>();

function flush(useBeacon = false): void {
  if (pending.size === 0) return;
  const batch = [...pending].slice(0, 200);
  for (const id of batch) {
    pending.delete(id);
    reported.add(id);
  }
  const body = JSON.stringify({ ids: batch });
  if (useBeacon && navigator.sendBeacon) {
    navigator.sendBeacon('/api/seen', new Blob([body], { type: 'application/json' }));
    return;
  }
  fetch('/api/seen', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
    keepalive: true,
  }).catch(() => batch.forEach((id) => (reported.delete(id), pending.add(id))));
}

const observer =
  typeof IntersectionObserver !== 'undefined'
    ? new IntersectionObserver(
        (entries) => {
          for (const e of entries) {
            const id = ids.get(e.target);
            if (id === undefined || reported.has(id) || pending.has(id)) continue;
            if (e.isIntersecting && e.intersectionRatio >= 0.5) {
              if (!timers.has(e.target)) {
                timers.set(
                  e.target,
                  setTimeout(() => {
                    timers.delete(e.target);
                    pending.add(id);
                    if (pending.size >= 20) flush();
                  }, SEEN_AFTER_MS),
                );
              }
            } else {
              clearTimeout(timers.get(e.target));
              timers.delete(e.target);
            }
          }
        },
        { threshold: [0, 0.5, 1] },
      )
    : null;

if (typeof window !== 'undefined') {
  setInterval(() => flush(), FLUSH_EVERY_MS);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flush(true);
  });
  window.addEventListener('pagehide', () => flush(true));
}

/** Start counting this card as seen once it has been mostly visible for a second. */
export function observeSeen(el: Element, id: number): () => void {
  if (!observer) return () => {};
  ids.set(el, id);
  observer.observe(el);
  return () => {
    observer.unobserve(el);
    clearTimeout(timers.get(el));
    timers.delete(el);
  };
}

export function resetSeenTracking(): void {
  pending.clear();
  reported.clear();
}
