import { stripHtml } from './text.ts';

export type DatePrecision = 'day' | 'month' | 'year' | 'range' | 'decade' | 'century' | 'unknown';

export interface ParsedDate {
  /** ISO-ish start: 'YYYY', 'YYYY-MM' or 'YYYY-MM-DD'. */
  start: string | null;
  end: string | null;
  precision: DatePrecision;
  circa: boolean;
  /** Human display, e.g. 'c. 1890', '1890s', '14 May 2003'. */
  display: string | null;
  era: EraBucket;
}

export type EraBucket =
  'pre-1800' | '1800-1899' | '1900-1949' | '1950-1999' | '2000-2019' | '2020+' | 'unknown';

const MONTHS = [
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
];
const MONTH_ABBR = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];
const MONTH_RE =
  '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?';

const UNKNOWN: ParsedDate = {
  start: null,
  end: null,
  precision: 'unknown',
  circa: false,
  display: null,
  era: 'unknown',
};

export function eraBucket(year: number | null): EraBucket {
  if (year === null || !Number.isFinite(year)) return 'unknown';
  if (year < 1800) return 'pre-1800';
  if (year < 1900) return '1800-1899';
  if (year < 1950) return '1900-1949';
  if (year < 2000) return '1950-1999';
  if (year < 2020) return '2000-2019';
  return '2020+';
}

function monthIndex(token: string): number {
  const t = token.toLowerCase().replace('.', '');
  return MONTHS.findIndex((m) => m.startsWith(t.slice(0, 3)));
}

function plausibleYear(y: number, maxYear: number): boolean {
  return y >= 1000 && y <= maxYear;
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

function ordinal(n: number): string {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (s[(v - 20) % 10] ?? s[v] ?? s[0]!);
}

/**
 * Parse the free-text dates that archives return ("c. 1890", "1890s", "between 1890 and 1900",
 * "29 September 2008 (created)", "19th century", "1900-05-14"). Unparseable input → unknown.
 * Only Common Era dates from year 1000 onward are recognised for now.
 */
export function parseDate(input: string | null | undefined, now = new Date()): ParsedDate {
  let s = stripHtml(input ?? '');
  // Wikidata/Commons template residue such as "date QS:P571,+1890-00-00T00:00:00Z/9".
  s = s
    .replace(/date QS:\S+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s || /^(unknown|undated|n\.?d\.?|no date)\b/i.test(s)) return UNKNOWN;
  const lower = s.toLowerCase();
  const maxYear = now.getUTCFullYear() + 1;
  const circa =
    /\b(c\.|ca\.?|circa|around|about|approx(imately)?\.?)(?=\s|\d)/i.test(lower) ||
    /^c\d/.test(lower);
  const prefix = circa ? 'c. ' : '';

  const result = (
    startYear: number,
    start: string,
    end: string | null,
    precision: DatePrecision,
    display: string,
  ): ParsedDate => ({
    start,
    end,
    precision,
    circa,
    display: prefix + display,
    era: eraBucket(startYear),
  });

  // Century: "19th century", "18th-century".
  const century = lower.match(/\b(\d{1,2})(?:st|nd|rd|th)[\s-]+century\b/);
  if (century) {
    const n = Number(century[1]);
    if (n >= 11 && n <= 21) {
      const startYear = (n - 1) * 100;
      return result(
        startYear,
        String(startYear),
        String(startYear + 99),
        'century',
        `${ordinal(n)} century`,
      );
    }
  }

  // Full ISO date: 1900-05-14 (month/day may be 00 in Wikidata-style values).
  const iso = lower.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
  if (iso) {
    const y = Number(iso[1]);
    const m = Number(iso[2]);
    const d = Number(iso[3]);
    if (plausibleYear(y, maxYear)) {
      if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
        return result(y, `${y}-${pad(m)}-${pad(d)}`, null, 'day', `${d} ${MONTH_ABBR[m - 1]} ${y}`);
      }
      if (m >= 1 && m <= 12)
        return result(y, `${y}-${pad(m)}`, null, 'month', `${MONTH_ABBR[m - 1]} ${y}`);
      return result(y, String(y), null, 'year', String(y));
    }
  }

  // Year range: "1890-1900", "1890 – 1900", "between 1890 and 1900", "1890 to 1900".
  const range = lower.match(/\b(\d{4})\s*(?:-|–|—|to|and|\/)\s*(\d{4})\b/);
  if (range) {
    const a = Number(range[1]);
    const b = Number(range[2]);
    if (plausibleYear(a, maxYear) && plausibleYear(b, maxYear) && b >= a) {
      if (a === b) return result(a, String(a), null, 'year', String(a));
      return result(a, String(a), String(b), 'range', `${a}–${b}`);
    }
  }

  // Decade: "1890s".
  const decade = lower.match(/\b(\d{3})0s\b/);
  if (decade) {
    const y = Number(decade[1]) * 10;
    if (plausibleYear(y, maxYear)) return result(y, String(y), String(y + 9), 'decade', `${y}s`);
  }

  // "29 September 2008" / "September 29, 2008".
  const dmy = lower.match(
    new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+${MONTH_RE}\\s*,?\\s+(\\d{4})\\b`),
  );
  const mdy = lower.match(
    new RegExp(`\\b${MONTH_RE}\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})\\b`),
  );
  const dayMatch = dmy
    ? { d: Number(dmy[1]), m: monthIndex(dmy[2]!), y: Number(dmy[3]) }
    : mdy
      ? { d: Number(mdy[2]), m: monthIndex(mdy[1]!), y: Number(mdy[3]) }
      : null;
  if (
    dayMatch &&
    dayMatch.m >= 0 &&
    dayMatch.d >= 1 &&
    dayMatch.d <= 31 &&
    plausibleYear(dayMatch.y, maxYear)
  ) {
    const { d, m, y } = dayMatch;
    return result(y, `${y}-${pad(m + 1)}-${pad(d)}`, null, 'day', `${d} ${MONTH_ABBR[m]} ${y}`);
  }

  // "May 1910".
  const my = lower.match(new RegExp(`\\b${MONTH_RE}\\s+(\\d{4})\\b`));
  if (my) {
    const m = monthIndex(my[1]!);
    const y = Number(my[2]);
    if (m >= 0 && plausibleYear(y, maxYear))
      return result(y, `${y}-${pad(m + 1)}`, null, 'month', `${MONTH_ABBR[m]} ${y}`);
  }

  // Bare year.
  const year = lower.match(/\b(\d{4})\b/);
  if (year) {
    const y = Number(year[1]);
    if (plausibleYear(y, maxYear)) return result(y, String(y), null, 'year', String(y));
  }

  return UNKNOWN;
}
