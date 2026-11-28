const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
    if (entity[0] === '#') {
      const code =
        entity[1] === 'x' || entity[1] === 'X'
          ? parseInt(entity.slice(2), 16)
          : parseInt(entity.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : '';
    }
    return NAMED_ENTITIES[entity.toLowerCase()] ?? match;
  });
}

/** Convert an HTML fragment to plain, single-spaced text. */
export function stripHtml(html: string | null | undefined): string {
  if (!html) return '';
  return decodeEntities(
    html
      .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<br\s*\/?>|<\/(p|div|li|h\d)>/gi, ' ')
      .replace(/<[^>]+>/g, ''),
  )
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Shorten text to at most `max` characters, preferring a sentence boundary,
 * then a word boundary, and marking cuts with an ellipsis.
 */
export function truncateExcerpt(text: string, max = 300): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  const slice = clean.slice(0, max);
  const sentenceEnd = Math.max(
    slice.lastIndexOf('. '),
    slice.lastIndexOf('! '),
    slice.lastIndexOf('? '),
  );
  if (sentenceEnd >= max * 0.5) return slice.slice(0, sentenceEnd + 1);
  const wordEnd = slice.lastIndexOf(' ');
  return (
    (wordEnd > max * 0.5 ? slice.slice(0, wordEnd) : slice.slice(0, max - 1)).replace(
      /[\s,;:.–—-]+$/,
      '',
    ) + '…'
  );
}

/** Lowercase, strip diacritics and punctuation, collapse whitespace. */
export function normaliseForKey(text: string | null | undefined): string {
  return (text ?? '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** Remove call-to-action tails sites append to descriptions ("… - by Aeon Video Watch on Aeon"). */
export function stripCallToAction(text: string): string {
  return text
    .replace(
      /\s*[-–—]?\s*(by [^.]{1,40}?\s+)?(Watch|Read|Listen)( it| now| more)? (on|at) [\p{L}][\p{L}\p{N} .'&-]{1,40}\.?$/u,
      '',
    )
    .replace(
      /\s*(Continue reading|Read more|Read the full (story|article))(\.{1,3}|…)?\s*(→|»)?$/i,
      '',
    )
    .trim();
}
