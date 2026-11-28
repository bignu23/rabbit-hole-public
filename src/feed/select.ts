/**
 * Discovery engine v1 — page selection (docs/PLAN.md §4.1).
 *
 * Pure and deterministic: the same candidates, seed, page and history always produce the same
 * page, which makes the rules testable. No engagement signals are used; a visitor's history only
 * removes items they've already seen (handled before this function is called).
 *
 * For each slot:
 *   1. Narrow the candidates: hard constraints (no adjacent same source, per-page source cap),
 *      end-of-page requirements (minimum formats and eras), and wildcard targeting. If a step
 *      leaves nothing, relax it and record which rule was relaxed.
 *   2. Choose a *source* by weighted random using configured source weights — never source size,
 *      so a 2-million-item archive can't drown a small magazine.
 *   3. Within that source, choose the item with the best score:
 *        quality × resurfacing × jitter − diversity penalties
 *      where penalties discourage repeating the format, era, region, subject or creator of
 *      recent cards.
 */

export interface Candidate {
  id: number;
  sourceId: string;
  format: string;
  era: string;
  region: string;
  subject: string;
  creator: string | null;
  quality: number;
  /** Ranking-only adjustment, independent of admission quality. */
  rankingMultiplier?: number;
  timesServed: number;
}

/** What we remember about cards already shown in this session (newest last). */
export type RecentCard = Pick<
  Candidate,
  'id' | 'sourceId' | 'format' | 'era' | 'region' | 'subject' | 'creator'
>;

export interface Rules {
  noAdjacentSource: boolean;
  maxPerSourcePerPage: number;
  minFormatsPerPage: number;
  minErasPerPage: number;
  /** Every Nth card (globally across the session) is a wildcard. 0 disables. */
  wildcardEvery: number;
  /** How many recent cards count when looking for under-represented subjects/regions. */
  wildcardWindow: number;
  /** Same creator is penalised within this many recent cards. */
  creatorWindow: number;
}

export const DEFAULT_RULES: Rules = {
  noAdjacentSource: true,
  maxPerSourcePerPage: 3,
  minFormatsPerPage: 3,
  minErasPerPage: 2,
  wildcardEvery: 8,
  wildcardWindow: 40,
  creatorWindow: 20,
};

export interface SelectOptions {
  pageSize: number;
  seed: number;
  page: number;
  /** Configured source weights (relative). Sources missing here get weight 1. */
  weights: Record<string, number>;
  /** Cards already shown this session, newest last (used across page boundaries). */
  recent: RecentCard[];
  /** Session-wide index of this page's first slot (keeps the wildcard cadence across pages). */
  startIndex: number;
  rules?: Partial<Rules>;
}

export type PickReason = 'weighted' | 'wildcard-subject' | 'wildcard-region' | 'requirement';

export interface PagePick {
  candidate: Candidate;
  reason: PickReason;
  /** Rules that had to be relaxed for this slot because the pool couldn't satisfy them. */
  relaxed: string[];
  score: number;
}

/** mulberry32: small, fast, seedable PRNG. */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Deterministic per-(seed, page, item) value in [0, 1). */
function itemNoise(seed: number, page: number, id: number): number {
  let h = (seed ^ Math.imul(page + 1, 0x9e3779b1) ^ Math.imul(id, 0x85ebca6b)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 0x846ca68b) >>> 0;
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

const known = (v: string | null | undefined): v is string => !!v && v !== 'unknown';

export function scoreCandidate(
  c: Candidate,
  history: RecentCard[],
  rules: Rules,
  noise: number,
): number {
  const quality = 0.5 + Math.max(0, Math.min(10, c.quality)) / 10; // 0.5 … 1.5
  const resurfacing = 1 + 0.5 / (1 + c.timesServed); // never-served items get a lift
  const jitter = 0.7 + 0.6 * noise; // controlled randomness: 0.7 … 1.3
  let score = quality * resurfacing * jitter * (c.rankingMultiplier ?? 1);

  const last = (n: number) => history.slice(-n);
  for (const h of last(2)) if (h.format === c.format) score -= 0.35;
  const prev = history[history.length - 1];
  if (prev && known(c.era) && prev.era === c.era) score -= 0.25;
  for (const h of last(2)) if (known(c.region) && h.region === c.region) score -= 0.2;
  for (const h of last(3)) if (known(c.subject) && h.subject === c.subject) score -= 0.25;
  if (c.creator && last(rules.creatorWindow).some((h) => h.creator === c.creator)) score -= 0.8;
  return score;
}

function weightedChoice<T>(items: T[], weight: (t: T) => number, random: () => number): T {
  const total = items.reduce((s, i) => s + Math.max(0, weight(i)), 0);
  if (total <= 0) return items[Math.floor(random() * items.length)]!;
  let r = random() * total;
  for (const item of items) {
    r -= Math.max(0, weight(item));
    if (r <= 0) return item;
  }
  return items[items.length - 1]!;
}

/** The least-represented value of `key` in the recent window, among values the pool can supply. */
function leastRepresented(
  pool: Candidate[],
  window: RecentCard[],
  key: 'subject' | 'region',
  random: () => number,
): string | null {
  const available = [...new Set(pool.map((c) => c[key]).filter(known))];
  if (available.length < 2) return null;
  const counts = new Map(available.map((v) => [v, 0]));
  for (const h of window) if (counts.has(h[key])) counts.set(h[key], counts.get(h[key])! + 1);
  const min = Math.min(...counts.values());
  const rarest = available.filter((v) => counts.get(v) === min).sort();
  return rarest[Math.floor(random() * rarest.length)] ?? null;
}

export function selectPage(candidates: Candidate[], opts: SelectOptions): PagePick[] {
  const rules: Rules = { ...DEFAULT_RULES, ...opts.rules };
  const random = prng((opts.seed ^ Math.imul(opts.page + 1, 0x27d4eb2d)) >>> 0);
  // Sort for determinism regardless of input order.
  let remaining = [...candidates].sort((a, b) => a.id - b.id);
  const history: RecentCard[] = [...opts.recent];
  const picks: PagePick[] = [];
  const perSource = new Map<string, number>();
  const formats = new Set<string>();
  const eras = new Set<string>();

  for (let slot = 0; slot < opts.pageSize && remaining.length > 0; slot++) {
    const globalIndex = opts.startIndex + slot;
    const slotsLeft = opts.pageSize - slot;
    const last = history[history.length - 1];

    const hard = (c: Candidate) =>
      (!rules.noAdjacentSource || !last || c.sourceId !== last.sourceId) &&
      (perSource.get(c.sourceId) ?? 0) < rules.maxPerSourcePerPage;

    const needFormats = Math.max(0, rules.minFormatsPerPage - formats.size);
    const needEras = Math.max(0, rules.minErasPerPage - eras.size);
    const mustFill = slotsLeft <= needFormats + needEras;
    const fills = (c: Candidate) =>
      (needFormats > 0 && !formats.has(c.format)) ||
      (needEras > 0 && known(c.era) && !eras.has(c.era));

    let reason: PickReason = 'weighted';
    let target: ((c: Candidate) => boolean) | null = null;
    if (
      !mustFill &&
      rules.wildcardEvery > 0 &&
      globalIndex % rules.wildcardEvery === rules.wildcardEvery - 1
    ) {
      // Alternate the wildcard's dimension: subject, then region, then subject…
      const key = Math.floor(globalIndex / rules.wildcardEvery) % 2 === 0 ? 'subject' : 'region';
      const value = leastRepresented(
        remaining.filter(hard),
        history.slice(-rules.wildcardWindow),
        key,
        random,
      );
      if (value) {
        target = (c) => c[key] === value;
        reason = key === 'subject' ? 'wildcard-subject' : 'wildcard-region';
      }
    }
    if (mustFill) reason = 'requirement';

    // Try progressively looser filters; remember what had to give.
    const attempts: { relaxed: string[]; ok: (c: Candidate) => boolean }[] = [
      { relaxed: [], ok: (c) => hard(c) && (!mustFill || fills(c)) && (!target || target(c)) },
      { relaxed: target ? ['wildcard'] : [], ok: (c) => hard(c) && (!mustFill || fills(c)) },
      { relaxed: mustFill ? ['page-mix'] : [], ok: hard },
      { relaxed: ['source-spacing'], ok: (c) => !mustFill || fills(c) },
      { relaxed: ['source-spacing', ...(mustFill ? ['page-mix'] : [])], ok: () => true },
    ];
    let pool: Candidate[] = [];
    let relaxed: string[] = [];
    for (const attempt of attempts) {
      pool = remaining.filter(attempt.ok);
      if (pool.length > 0) {
        relaxed = attempt.relaxed;
        break;
      }
    }
    if (relaxed.includes('wildcard')) reason = 'weighted';

    // Stage 1: source by configured weight, damped if it appeared in the last few cards.
    const sources = [...new Set(pool.map((c) => c.sourceId))].sort();
    const recentSources = history.slice(-3).map((h) => h.sourceId);
    const source = weightedChoice(
      sources,
      (s) => (opts.weights[s] ?? 1) * (recentSources.includes(s) ? 0.35 : 1),
      random,
    );

    // Stage 2: best-scoring item within the source.
    let best: Candidate | null = null;
    let bestScore = -Infinity;
    for (const c of pool) {
      if (c.sourceId !== source) continue;
      const s = scoreCandidate(c, history, rules, itemNoise(opts.seed, opts.page, c.id));
      if (s > bestScore) {
        best = c;
        bestScore = s;
      }
    }
    if (!best) break;

    picks.push({ candidate: best, reason, relaxed, score: Math.round(bestScore * 1000) / 1000 });
    history.push(best);
    perSource.set(best.sourceId, (perSource.get(best.sourceId) ?? 0) + 1);
    formats.add(best.format);
    if (known(best.era)) eras.add(best.era);
    remaining = remaining.filter((c) => c.id !== best!.id);
  }
  return picks;
}

/** Check a page against the hard rules (used by tests and the admin preview). */
export function checkPage(
  page: RecentCard[],
  previous: RecentCard | undefined,
  rules: Rules = DEFAULT_RULES,
): string[] {
  const problems: string[] = [];
  let prev = previous;
  const perSource = new Map<string, number>();
  for (const c of page) {
    if (rules.noAdjacentSource && prev && prev.sourceId === c.sourceId)
      problems.push(`adjacent:${c.sourceId}`);
    perSource.set(c.sourceId, (perSource.get(c.sourceId) ?? 0) + 1);
    prev = c;
  }
  for (const [s, n] of perSource) if (n > rules.maxPerSourcePerPage) problems.push(`cap:${s}=${n}`);
  if (new Set(page.map((c) => c.format)).size < Math.min(rules.minFormatsPerPage, page.length))
    problems.push('formats');
  if (
    new Set(page.map((c) => c.era).filter(known)).size < Math.min(rules.minErasPerPage, page.length)
  )
    problems.push('eras');
  return problems;
}
