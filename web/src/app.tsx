import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import type { FeedCard, FeedPage } from '../../src/feed/types.ts';
import { stopAudio } from './audio.ts';
import { Card } from './cards.tsx';
import {
  clearHistory,
  deleteEverything,
  fetchCounts,
  loadSaves,
  resetSaved,
  resetSeenTracking,
  useSaved,
  useToast,
  type Counts,
} from './visitor.ts';

function Toast() {
  const message = useToast();
  return (
    <div class="toast" role="status" aria-live="polite">
      {message}
    </div>
  );
}

type Status = 'idle' | 'loading' | 'error' | 'exhausted';
type View = 'feed' | 'saved';

async function fetchPage(session: string | null, shuffle = false): Promise<FeedPage> {
  const params = new URLSearchParams();
  if (session) params.set('session', session);
  if (shuffle) params.set('shuffle', '1');
  const res = await fetch(`/api/feed?${params}`, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`Feed request failed (${res.status})`);
  return (await res.json()) as FeedPage;
}

const viewFromHash = (): View => (location.hash === '#saved' ? 'saved' : 'feed');

const Logo = () => (
  <svg width="26" height="26" viewBox="0 0 32 32" aria-hidden="true">
    <rect width="32" height="32" rx="8" fill="var(--accent)" />
    <ellipse cx="16" cy="19" rx="10" ry="6" fill="#1c1a17" />
    <ellipse cx="16" cy="18" rx="6" ry="3.2" fill="#000" />
  </svg>
);

const ShuffleIcon = () => (
  <svg
    width="16"
    height="16"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="2.2"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="M16 3h5v5M4 20 21 3M21 16v5h-5M15 15l6 6M4 4l5 5" />
  </svg>
);

const BookmarkIcon = () => (
  <svg
    width="16"
    height="16"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="2.2"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="M6 3h12v18l-6-4.5L6 21z" />
  </svg>
);

function SavedLink({ active }: { active: boolean }) {
  const { count } = useSaved();
  return (
    <a
      class={`btn${active ? ' btn-active' : ''}`}
      href="#saved"
      aria-current={active ? 'page' : undefined}
    >
      <BookmarkIcon />
      <span class="btn-label">Saved</span>
      {count > 0 && (
        <span class="count" aria-label={`${count} saved`}>
          {count}
        </span>
      )}
    </a>
  );
}

function SavedView({ onReset }: { onReset: () => void }) {
  const [items, setItems] = useState<FeedCard[] | null>(null);
  const [counts, setCounts] = useState<Counts | null>(null);
  const [error, setError] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const refreshCounts = () =>
    fetchCounts()
      .then(setCounts)
      .catch(() => {});
  useEffect(() => {
    loadSaves()
      .then(setItems)
      .catch(() => setError(true));
    void refreshCounts();
  }, []);

  const onClearHistory = async () => {
    if (!confirm('Forget which items you’ve seen and hidden? Your saved items stay.')) return;
    await clearHistory();
    resetSeenTracking();
    onReset();
    setMessage('Seen history cleared. Items you’ve seen can appear in the feed again.');
    void refreshCounts();
  };

  const onDeleteEverything = async () => {
    if (
      !confirm(
        'Delete everything Rabbit Hole remembers about this browser, including saved items? This can’t be undone.',
      )
    )
      return;
    await deleteEverything();
    resetSaved();
    resetSeenTracking();
    setItems([]);
    onReset();
    setMessage('Everything deleted. This browser now starts fresh.');
    void refreshCounts();
  };

  return (
    <div class="feed saved-view">
      <h1 class="page-title">Saved</h1>
      {error && (
        <div class="notice" role="alert">
          <strong>Couldn’t load your saved items.</strong>
        </div>
      )}
      {items === null && !error && <div class="skeleton" aria-hidden="true" />}
      {items?.length === 0 && (
        <div class="notice">
          <strong>Nothing saved yet.</strong>
          <span>Tap Save on anything worth keeping; it will wait for you here.</span>
          <a class="btn btn-primary" href="#">
            Back to the feed
          </a>
        </div>
      )}
      {items?.map((card, i) => (
        <Card key={card.id} card={card} index={i} mode="saved" />
      ))}

      <section class="your-data" aria-labelledby="your-data-title">
        <h2 id="your-data-title">Your data</h2>
        <p>
          Rabbit Hole recognises this browser by a random ID in a cookie. There’s no account, name,
          email or tracking. It remembers only what you’ve seen, hidden and saved, so the feed
          doesn’t repeat itself.
        </p>
        {counts && (
          <p class="muted" data-testid="counts">
            Seen {counts.seen} · Hidden {counts.dismissed} · Saved {counts.saved}
          </p>
        )}
        <div class="data-actions">
          <button type="button" class="btn" onClick={() => void onClearHistory()}>
            Clear seen history
          </button>
          <button type="button" class="btn btn-danger" onClick={() => void onDeleteEverything()}>
            Delete everything
          </button>
        </div>
        {message && (
          <p role="status" class="muted">
            {message}
          </p>
        )}
      </section>
    </div>
  );
}

export function App() {
  const [view, setView] = useState<View>(viewFromHash);
  const [items, setItems] = useState<FeedCard[]>([]);
  const [status, setStatus] = useState<Status>('idle');
  const session = useRef<string | null>(null);
  const loading = useRef(false);
  const sentinel = useRef<HTMLDivElement>(null);
  const generation = useRef(0);
  const feedScroll = useRef(0);
  const staleFeed = useRef(false);

  const loadMore = useCallback(async (shuffle = false) => {
    if (loading.current && !shuffle) return;
    loading.current = true;
    const gen = shuffle ? ++generation.current : generation.current;
    setStatus('loading');
    try {
      const page = await fetchPage(shuffle ? null : session.current, shuffle);
      if (gen !== generation.current) return; // a shuffle superseded this request
      session.current = page.session;
      setItems((prev) => (shuffle ? page.items : [...prev, ...page.items]));
      setStatus(page.exhausted ? 'exhausted' : 'idle');
    } catch {
      if (gen === generation.current) setStatus('error');
    } finally {
      if (gen === generation.current) loading.current = false;
    }
  }, []);

  const shuffle = useCallback(() => {
    stopAudio();
    setItems([]);
    if (location.hash) history.pushState(null, '', location.pathname);
    setView('feed');
    window.scrollTo({ top: 0 });
    void loadMore(true);
  }, [loadMore]);

  // Routing: #saved shows saved items; anything else is the feed (kept mounted, scroll restored).
  useEffect(() => {
    const onHash = () => {
      const next = viewFromHash();
      setView((prev) => {
        if (prev === 'feed' && next === 'saved') feedScroll.current = window.scrollY;
        return next;
      });
    };
    window.addEventListener('hashchange', onHash);
    window.addEventListener('popstate', onHash);
    return () => {
      window.removeEventListener('hashchange', onHash);
      window.removeEventListener('popstate', onHash);
    };
  }, []);

  useEffect(() => {
    if (view === 'saved') {
      window.scrollTo({ top: 0 });
    } else if (staleFeed.current) {
      staleFeed.current = false;
      shuffle();
    } else {
      window.scrollTo({ top: feedScroll.current });
    }
  }, [view]);

  // First page on open: no onboarding, no questions. Saved ids load alongside for the header count.
  useEffect(() => {
    void loadMore();
    loadSaves().catch(() => {});
  }, [loadMore]);

  // Infinite scroll: fetch the next page well before the reader reaches the end.
  useEffect(() => {
    const el = sentinel.current;
    if (!el || view !== 'feed') return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting) && status === 'idle' && items.length > 0)
          void loadMore();
      },
      { rootMargin: '1400px 0px' },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [status, items.length, loadMore, view]);

  return (
    <>
      <header class="topbar">
        <div class="topbar-inner">
          <a class="wordmark" href="#" aria-label="Rabbit Hole, home">
            <Logo />
            <span>Rabbit Hole</span>
          </a>
          <SavedLink active={view === 'saved'} />
          <button
            type="button"
            class="btn btn-primary"
            onClick={shuffle}
            disabled={status === 'loading' && items.length === 0}
          >
            <ShuffleIcon />
            Shuffle
          </button>
        </div>
      </header>
      <main>
        {view === 'saved' && (
          <SavedView
            onReset={() => {
              staleFeed.current = true;
            }}
          />
        )}
        <div hidden={view !== 'feed'}>
          <h1 class="visually-hidden">Discovery feed</h1>
          <div class="feed" role="feed" aria-busy={status === 'loading'} aria-label="Discoveries">
            {items.map((card, i) => (
              <Card key={card.id} card={card} index={i} />
            ))}
            {status === 'loading' &&
              Array.from({ length: items.length === 0 ? 3 : 2 }, (_, i) => (
                <div key={`s${i}`} class="skeleton" aria-hidden="true" />
              ))}
          </div>
          {status === 'error' && (
            <div class="notice" role="alert">
              <strong>Couldn’t reach the feed.</strong>
              <button type="button" class="btn" onClick={() => void loadMore()}>
                Try again
              </button>
            </div>
          )}
          {status === 'exhausted' && (
            <div class="notice">
              <strong>You’ve reached the bottom of the rabbit hole — for now.</strong>
              <span>Everything we have has been shown. Shuffle to start a fresh path.</span>
              <button type="button" class="btn btn-primary" onClick={shuffle}>
                <ShuffleIcon />
                Shuffle
              </button>
            </div>
          )}
          <div ref={sentinel} class="sentinel" aria-hidden="true" />
        </div>
      </main>
      <Toast />
    </>
  );
}
