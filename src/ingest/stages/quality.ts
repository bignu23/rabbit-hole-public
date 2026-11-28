import type { Format } from '../types.ts';

/**
 * Transparent, rule-based quality scoring (docs/PLAN.md §4.2).
 * Each rule returns points (or null when it does not apply) and the reasons are stored
 * with the item so the admin can show exactly why an item scored as it did.
 */
export interface QualityInput {
  format: Format;
  title: string;
  excerpt: string | null;
  hasDate: boolean;
  licenceKnown: boolean;
  thumbUrl: string | null;
  trustTier: number;
  signals: Record<string, unknown>;
}

export type QualityReason = [rule: string, points: number];

interface Rule {
  id: string;
  apply(input: QualityInput): number | null;
}

const GENERIC_TITLE =
  /^(untitled|no title|unknown|image|photo|photograph|picture|scan|page|plate|figure|fig|file|document|item|object|\d+)([\s._-]*\d+)?$/i;
const VOLUME_ONLY =
  /^(ed|edn|edition|vol|volume|part|pt|no|number|issue|book|bk)\.?\s*[\divxlc]+\.?$/i;
const CAMERA_FILENAME = /^(img|dsc|dscn|dscf|dcim|pict|p|gopr|mvi|wp|pxl)[\s_-]?\d{3,}/i;
const ARCHIVE_BOILERPLATE = /\b(box|folder|reel|lot)\s*\d+[,\s]+(folder|item|frame|no\.?)\s*\d+/i;
const CLICKBAIT =
  /(you won'?t believe|shocking|jaw[- ]dropping|mind[- ]blowing|\btop \d+\b|^\d+ (things|reasons|ways|facts|photos)\b|must[- ]see|goes viral)/i;

function shortSide(signals: Record<string, unknown>): number | null {
  const w = Number(signals.originalWidth);
  const h = Number(signals.originalHeight);
  return Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0 ? Math.min(w, h) : null;
}

export const QUALITY_RULES: Rule[] = [
  {
    id: 'large_image',
    apply: (i) => {
      if (i.format !== 'image') return null;
      const side = shortSide(i.signals);
      if (side === null) return null;
      if (side >= 1000) return 2;
      if (side < 400) return -2;
      return 0;
    },
  },
  {
    id: 'no_thumbnail',
    apply: (i) => (i.format === 'image' && !i.thumbUrl ? -3 : null),
  },
  {
    id: 'has_excerpt',
    apply: (i) => {
      const len = i.excerpt?.length ?? 0;
      if (len >= 80) return 1;
      if (len === 0) return -1;
      return 0;
    },
  },
  { id: 'has_date', apply: (i) => (i.hasDate ? 1 : null) },
  { id: 'licence_known', apply: (i) => (i.licenceKnown ? 1 : null) },
  {
    id: 'trust_tier',
    apply: (i) => (i.trustTier === 1 ? 2 : i.trustTier >= 3 ? -1 : null),
  },
  { id: 'curated_selection', apply: (i) => (i.signals.curated === true ? 2 : null) },
  {
    // A real discussion (≥ 20 comments) is context in its own right when a link has no description.
    id: 'has_discussion',
    apply: (i) => (Number(i.signals.comments ?? 0) >= 20 ? 1 : null),
  },
  {
    id: 'generic_title',
    apply: (i) =>
      GENERIC_TITLE.test(i.title.trim()) ||
      CAMERA_FILENAME.test(i.title.trim()) ||
      VOLUME_ONLY.test(i.title.trim()) ||
      ARCHIVE_BOILERPLATE.test(i.title)
        ? -3
        : null,
  },
  {
    id: 'clickbait',
    apply: (i) => {
      const letters = i.title.replace(/[^\p{L}]/gu, '');
      const upper = letters.replace(/[^\p{Lu}]/gu, '');
      const shouting = letters.length > 10 && upper.length / letters.length > 0.7;
      return CLICKBAIT.test(i.title) || shouting ? -2 : null;
    },
  },
  { id: 'very_short_title', apply: (i) => (i.title.trim().length < 4 ? -1 : null) },
];

export const DEFAULT_MIN_QUALITY = 2;

export function scoreQuality(input: QualityInput): { score: number; reasons: QualityReason[] } {
  const reasons: QualityReason[] = [];
  let score = 0;
  for (const rule of QUALITY_RULES) {
    const points = rule.apply(input);
    if (points === null || points === 0) continue;
    reasons.push([rule.id, points]);
    score += points;
  }
  return { score, reasons };
}
