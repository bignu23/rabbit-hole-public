import type { FeedCard } from '../../src/feed/types.ts';

export const FORMAT_LABEL: Record<string, string> = {
  image: 'Image',
  article: 'Article',
  document: 'Book & document',
  video: 'Film',
  audio: 'Sound',
  website: 'Website',
  discussion: 'Discussion',
};

export function duration(seconds: number | null | undefined): string | null {
  if (!seconds || seconds <= 0) return null;
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${m}:${String(s).padStart(2, '0')}`;
}

let languageNames: Intl.DisplayNames | null = null;
try {
  languageNames = new Intl.DisplayNames(['en'], { type: 'language' });
} catch {
  languageNames = null;
}

/** Human language name for non-English items ("te" → "Telugu"); null for English/unknown. */
export function languageName(code: string | null | undefined): string | null {
  if (!code || code === 'en') return null;
  if (!/^[a-z]{2,3}$/.test(code)) return null;
  try {
    const name = languageNames?.of(code);
    return name && name.toLowerCase() !== code ? name : null;
  } catch {
    return null;
  }
}

export function domainOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

/** "Public domain" or a CC licence code; null when rights are unknown (we then say nothing). */
export function licenceLabel(card: FeedCard): string | null {
  const code = card.licence.code;
  if (!code) return null;
  if (code === 'PD' || /^public domain$/i.test(code)) return 'Public domain';
  if (/^https?:/.test(code)) return card.licence.url ? 'Open licence' : null;
  return code;
}

export function compactNumber(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n);
}

/**
 * Image hosts that set cookies on thumbnail responses AND reliably send CORS headers, so we can
 * request their images in "anonymous" mode: no cookies are sent or stored. Wikimedia's image
 * servers otherwise set GeoIP and identifier cookies. Hosts that set no cookies (Wellcome IIIF,
 * archive.org) load normally — Wellcome's CDN sometimes omits CORS headers from cached copies,
 * which made anonymous requests fail (found by measuring the real feed: 27 of 77 thumbnails).
 */
const CORS_IMAGE_HOSTS = ['upload.wikimedia.org', 'thumb.wikimedia.org'];

export function anonymousCors(url: string): 'anonymous' | undefined {
  try {
    return CORS_IMAGE_HOSTS.includes(new URL(url).hostname) ? 'anonymous' : undefined;
  } catch {
    return undefined;
  }
}
