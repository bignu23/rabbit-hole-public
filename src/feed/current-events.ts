/** D5: reversible ranking-only penalty. No ingestion rejection or source exclusion. */
export const NEWS_DOMAINS = [
  'nytimes.com',
  'wsj.com',
  'bloomberg.com',
  'ft.com',
  'reuters.com',
  'apnews.com',
  'bbc.co.uk',
  'bbc.com',
  'cnn.com',
  'theguardian.com',
  'washingtonpost.com',
  'techcrunch.com',
  'theverge.com',
  'engadget.com',
  'businessinsider.com',
  'cnbc.com',
  'forbes.com',
  'venturebeat.com',
  'axios.com',
  'politico.com',
  'zdnet.com',
  'theregister.com',
  'arstechnica.com',
  'economist.com',
  'fortune.com',
  'latimes.com',
  'nbcnews.com',
  'cbsnews.com',
  'foxnews.com',
  'npr.org',
  'theatlantic.com',
  'vice.com',
  'gizmodo.com',
  'mashable.com',
  'wired.com',
];
export const CURRENT_EVENTS_MULTIPLIER = 0.5;
export function currentEventsMultiplier(
  item: {
    title: string;
    url?: string;
    excerpt: string | null;
    date_start: string | null;
    date_end?: string | null;
    format: string;
  },
  now = new Date(),
): number {
  if (!['article', 'discussion', 'website'].includes(item.format)) return 1;
  const year = Number((item.date_start ?? '').slice(0, 4));
  const currentYear = now.getUTCFullYear();
  // Original dates, never upload dates; unknown/future dates do not establish recency.
  if (!year || year < currentYear - 1 || year > currentYear) return 1;
  const text = `${item.title} ${item.excerpt ?? ''}`;
  const historical =
    /\b(histor(?:y|ical)|\d{2}(?:th|st|nd|rd)[ -]century|(?:1[0-9]{3})s?|ancient|medieval)\b/i;
  if (historical.test(item.title)) return 1;
  const politicsOrNews =
    /\b(politic(?:s|al)|elections?|parliament|presiden(?:t|tial)|prime minister|government|legislation|geopolitic\w*|alt-right|ceasefire|breaking news|news bulletin|current affairs|today'?s news)\b/i;
  let newsDomain = false;
  try {
    const host = new URL(item.url ?? '').hostname;
    newsDomain = NEWS_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
  } catch {
    /* Missing URL is fine in standalone classification. */
  }
  return newsDomain || politicsOrNews.test(text) ? CURRENT_EVENTS_MULTIPLIER : 1;
}
