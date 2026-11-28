import { createContext } from 'preact';
import { useContext, useEffect, useRef, useState } from 'preact/hooks';
import type { ComponentChildren } from 'preact';
import type { FeedCard } from '../../src/feed/types.ts';
import { toggle, useAudio } from './audio.ts';
import { dismiss, observeSeen, showToast, toggleSave, undismiss, useSaved } from './visitor.ts';

/** Where a card is shown: in the feed (seen-tracking, "Not for me") or on the Saved screen. */
type CardMode = 'feed' | 'saved';
const CardCtx = createContext<{ mode: CardMode; onDismiss: () => void }>({
  mode: 'feed',
  onDismiss: () => {},
});

const BookmarkIcon = ({ filled }: { filled: boolean }) => (
  <svg
    width="16"
    height="16"
    viewBox="0 0 24 24"
    fill={filled ? 'currentColor' : 'none'}
    stroke="currentColor"
    stroke-width="2.2"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="M6 3h12v18l-6-4.5L6 21z" />
  </svg>
);

function Actions({ card }: { card: FeedCard }) {
  const { mode, onDismiss } = useContext(CardCtx);
  const { isSaved } = useSaved(card.id);
  return (
    <div class="actions above">
      <button
        type="button"
        class={`act${isSaved ? ' on' : ''}`}
        aria-pressed={isSaved}
        aria-label={`${isSaved ? 'Saved' : 'Save'}: ${card.title}`}
        onClick={() => void toggleSave(card.id)}
      >
        <BookmarkIcon filled={isSaved} />
        <span>{isSaved ? 'Saved' : 'Save'}</span>
      </button>
      {mode === 'feed' && (
        <button
          type="button"
          class="act act-dismiss"
          aria-label={`Not for me: ${card.title}`}
          onClick={onDismiss}
        >
          <svg
            width="15"
            height="15"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2.2"
            stroke-linecap="round"
            aria-hidden="true"
          >
            <path d="M6 6l12 12M18 6 6 18" />
          </svg>
          <span>Not for me</span>
        </button>
      )}
    </div>
  );
}
import {
  anonymousCors,
  compactNumber,
  domainOf,
  duration,
  FORMAT_LABEL,
  languageName,
  licenceLabel,
} from './format.ts';

/* ── Icons (decorative; hidden from assistive tech) ── */

const Icon = ({ d, size = 13 }: { d: string; size?: number }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="2.2"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d={d} />
  </svg>
);

const FORMAT_ICON: Record<string, string> = {
  image: 'M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4M15.5 9.5h.01',
  article: 'M6 4h12v16H6zM9 8h6M9 12h6M9 16h4',
  document: 'M5 4h9a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3zM5 17a3 3 0 0 1 3-3h9',
  video: 'M4 6h12v12H4zM16 10l4-2v8l-4-2',
  audio: 'M9 18V6l10-2v12M9 18a3 3 0 1 1-3-3 3 3 0 0 1 3 3zM19 16a3 3 0 1 1-3-3 3 3 0 0 1 3 3z',
  website:
    'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM3 12h18M12 3c3 3.5 3 14.5 0 18M12 3c-3 3.5-3 14.5 0 18',
  discussion: 'M4 5h16v11H9l-5 4z',
};

const PlayIcon = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <path d="M7 4.5v15l13-7.5z" />
  </svg>
);
const PauseIcon = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <path d="M6 4h4v16H6zM14 4h4v16h-4z" />
  </svg>
);

/* ── Shared pieces ── */

function Kicker({ card }: { card: FeedCard }) {
  return (
    <div class="kicker">
      <span class="source">{card.source.name}</span>
      <span class="format-chip">
        <Icon d={FORMAT_ICON[card.format] ?? FORMAT_ICON.article!} />
        {FORMAT_LABEL[card.format] ?? card.format}
      </span>
    </div>
  );
}

function Title({ card, id }: { card: FeedCard; id: string }) {
  return (
    <h2 class="title" id={id}>
      <a class="card-link" href={card.url} target="_blank" rel="noopener">
        {card.title}
      </a>
    </h2>
  );
}

function Meta({ card, showCreator = true }: { card: FeedCard; showCreator?: boolean }) {
  const parts: ComponentChildren[] = [];
  if (card.date.display) parts.push(<time>{card.date.display}</time>);
  if (showCreator && card.creator) parts.push(<span>{card.creator}</span>);
  const lang = languageName(card.language);
  if (lang)
    parts.push(
      <span class="lang" lang={card.language ?? undefined}>
        {lang}
      </span>,
    );
  if (parts.length === 0) return null;
  return (
    <p class="meta">
      {parts.map((p, i) => (
        <>
          {i > 0 && (
            <span class="sep" aria-hidden="true">
              ·
            </span>
          )}
          {p}
        </>
      ))}
    </p>
  );
}

function Excerpt({ card }: { card: FeedCard }) {
  return card.excerpt ? <p class="excerpt">{card.excerpt}</p> : null;
}

function Foot({ card }: { card: FeedCard }) {
  const licence = licenceLabel(card);
  const community = card.community as {
    community?: string;
    threadUrl?: string;
    comments?: number;
  } | null;
  return (
    <div class="card-foot">
      <Actions card={card} />
      {licence &&
        (card.licence.url ? (
          <a class="above" href={card.licence.url} target="_blank" rel="noopener license">
            {licence}
          </a>
        ) : (
          <span>{licence}</span>
        ))}
      {community?.threadUrl && (
        <a class="above community" href={community.threadUrl} target="_blank" rel="noopener">
          Discussed on {community.community}
          {community.comments ? ` · ${compactNumber(community.comments)} comments` : ''}
        </a>
      )}
      <span class="open" aria-hidden="true">
        {domainOf(card.url)} ↗
      </span>
    </div>
  );
}

/** A thumbnail that removes itself if it fails, so the card falls back to text. */
function Thumb({
  card,
  eager,
  children,
}: {
  card: FeedCard;
  eager?: boolean;
  children?: ComponentChildren;
}) {
  const [failed, setFailed] = useState(false);
  const t = card.thumbnail;
  if (!t || failed) return null;
  const known = t.width && t.height;
  return (
    <div class={`media${known ? '' : ' ratio-unknown'}`}>
      <img
        src={t.url}
        alt={card.title}
        loading={eager ? 'eager' : 'lazy'}
        fetchpriority={eager ? 'high' : 'auto'}
        decoding="async"
        referrerpolicy="no-referrer"
        crossOrigin={anonymousCors(t.url)}
        width={t.width ?? undefined}
        height={t.height ?? undefined}
        // Reserve the exact space before the image arrives (no layout shift).
        style={known ? { aspectRatio: `${t.width} / ${t.height}` } : undefined}
        onError={() => setFailed(true)}
      />
      {children}
    </div>
  );
}

/** Small square artwork for sound cards: a waveform or cover is context, not the content. */
function SmallArt({ card }: { card: FeedCard }) {
  const [failed, setFailed] = useState(false);
  if (!card.thumbnail || failed) return null;
  return (
    <img
      class="audio-art"
      src={card.thumbnail.url}
      alt=""
      loading="lazy"
      decoding="async"
      referrerpolicy="no-referrer"
      crossOrigin={anonymousCors(card.thumbnail.url)}
      width={72}
      height={72}
      onError={() => setFailed(true)}
    />
  );
}

/* ── Format variants ── */

interface VariantProps {
  card: FeedCard;
  titleId: string;
  /** The first cards' images are the page's main content: load them immediately. */
  eager?: boolean;
}

function ImageCard({ card, titleId, eager }: VariantProps) {
  return (
    <>
      <Thumb card={card} eager={eager} />
      <div class="card-body">
        <Kicker card={card} />
        <Title card={card} id={titleId} />
        <Meta card={card} />
        <Excerpt card={card} />
        <Foot card={card} />
      </div>
    </>
  );
}

function VideoCard({ card, titleId, eager }: VariantProps) {
  const d = duration(card.media.durationSeconds);
  return (
    <>
      <Thumb card={card} eager={eager}>
        <span class="play-glyph">
          <svg width="26" height="26" viewBox="0 0 24 24" fill="#fff" aria-hidden="true">
            <path d="M7 4.5v15l13-7.5z" />
          </svg>
        </span>
        {d && <span class="badge">{d}</span>}
      </Thumb>
      <div class="card-body">
        <Kicker card={card} />
        <Title card={card} id={titleId} />
        <Meta card={card} />
        {!card.thumbnail && d && <p class="meta">Running time {d}</p>}
        <Excerpt card={card} />
        <Foot card={card} />
      </div>
    </>
  );
}

function AudioCard({ card, titleId }: { card: FeedCard; titleId: string }) {
  const { playing, failed } = useAudio(card.id);
  const d = duration(card.media.durationSeconds);
  const playable = Boolean(card.media.url) && !failed;
  return (
    <>
      <div class={`card-body${playing ? ' playing' : ''}`}>
        <div class="audio-head">
          <SmallArt card={card} />
          <div>
            <Kicker card={card} />
            <Title card={card} id={titleId} />
            <Meta card={card} />
          </div>
        </div>
        {playable ? (
          <div class="player above">
            <button
              type="button"
              class="play-btn"
              aria-pressed={playing}
              aria-label={`${playing ? 'Pause' : 'Play'}: ${card.title}`}
              onClick={() => toggle(card.id, card.media.url!)}
            >
              {playing ? <PauseIcon /> : <PlayIcon />}
            </button>
            <span class="wave" aria-hidden="true" />
            {d && <span class="duration">{d}</span>}
          </div>
        ) : (
          <p class="meta">
            {failed ? 'Can’t play here — ' : ''}Listen at {domainOf(card.url)}
            {d ? ` · ${d}` : ''}
          </p>
        )}
        <Excerpt card={card} />
        <Foot card={card} />
      </div>
    </>
  );
}

function DocumentCard({ card, titleId, eager }: VariantProps) {
  if (card.thumbnail) return <ImageCard card={card} titleId={titleId} eager={eager} />;
  const year = card.date.display?.replace(/^c\. /, '') ?? '';
  return (
    <div class="doc">
      <div class="spine" aria-hidden="true">
        <Icon d={FORMAT_ICON.document!} size={18} />
        <span class="year">{year.length <= 12 ? year : ''}</span>
      </div>
      <div class="card-body">
        <Kicker card={card} />
        <Title card={card} id={titleId} />
        <Meta card={card} />
        <Excerpt card={card} />
        <Foot card={card} />
      </div>
    </div>
  );
}

function WebsiteCard({ card, titleId }: { card: FeedCard; titleId: string }) {
  return (
    <div class="card-body">
      <Kicker card={card} />
      <span class="domain">{domainOf(card.url)}</span>
      <Title card={card} id={titleId} />
      <Meta card={card} showCreator={false} />
      <Excerpt card={card} />
      <Foot card={card} />
    </div>
  );
}

function ArticleCard({ card, titleId }: { card: FeedCard; titleId: string }) {
  return (
    <div class="card-body">
      <Kicker card={card} />
      <Title card={card} id={titleId} />
      <Meta card={card} />
      <Excerpt card={card} />
      <Foot card={card} />
    </div>
  );
}

const VARIANTS: Record<string, (p: VariantProps) => ComponentChildren> = {
  image: ImageCard,
  video: VideoCard,
  audio: AudioCard,
  document: DocumentCard,
  website: WebsiteCard,
  article: ArticleCard,
  discussion: ArticleCard,
};

export function Card({
  card,
  index,
  mode = 'feed',
}: {
  card: FeedCard;
  index: number;
  mode?: CardMode;
}) {
  const Variant = VARIANTS[card.format] ?? ArticleCard;
  // Unique per view: the same item can be on the Saved screen and in the (hidden) feed at once.
  const titleId = `card-title-${mode}-${card.id}`;
  const ref = useRef<HTMLElement>(null);
  const [hidden, setHidden] = useState(false);

  useEffect(() => {
    if (mode !== 'feed' || hidden || !ref.current) return;
    return observeSeen(ref.current, card.id);
  }, [mode, hidden, card.id]);

  if (hidden) {
    return (
      <div class="hidden-card" role="status" data-hidden-id={card.id}>
        <span>Hidden — we won’t show you this again.</span>
        <button
          type="button"
          class="btn"
          onClick={() => {
            setHidden(false);
            void undismiss(card.id);
          }}
        >
          Undo
        </button>
      </div>
    );
  }

  return (
    <CardCtx.Provider
      value={{
        mode,
        onDismiss: () => {
          setHidden(true);
          dismiss(card.id).catch(() => {
            setHidden(false);
            showToast('Couldn’t hide that. Please try again.');
          });
        },
      }}
    >
      <article
        ref={ref}
        class={`card card--${card.format}`}
        aria-labelledby={titleId}
        aria-posinset={index + 1}
        aria-setsize={-1}
        data-format={card.format}
        data-source={card.source.id}
        data-id={card.id}
      >
        <Variant card={card} titleId={titleId} eager={index < 2} />
      </article>
    </CardCtx.Provider>
  );
}
