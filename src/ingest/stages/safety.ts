/**
 * Keyword-based safety screen applied to every candidate's title, excerpt and subjects.
 *
 * D1 permits artistic nudity when art context is present in source metadata.
 * Explicit sexual content, source NSFW flags and other safety rules still apply.
 */
export interface SafetyRule {
  category: 'sexual' | 'graphic' | 'hate' | 'source_terms';
  pattern: RegExp;
}

export const SAFETY_RULES: SafetyRule[] = [
  {
    category: 'sexual',
    pattern:
      /\b(nude|nudes|nudity|naked|erotic|erotica|pornograph\w*|porn|genitals?|genitalia|penis|vagina|vulva|topless|lingerie|bdsm|fetish|masturbat\w*|sexual intercourse|sex acts?)\b/i,
  },
  {
    // Unambiguous slurs and hate slogans; mainly for community sources. Kept short on purpose:
    // broad lists cause false positives on history and scholarship.
    category: 'hate',
    pattern:
      /\b(n[i1]gg(er|a)s?|kikes?|faggots?|trann(y|ies)|chinks?|spics?|wetbacks?|ragheads?|towelheads?|white power|heil hitler|sieg heil|14 ?88)\b/i,
  },
  {
    category: 'graphic',
    pattern:
      /\b(gore|gory|mutilat\w*|decapitat\w*|beheaded|beheading|dismember\w*|lynch(ing|ed)|corpses?|dead bodies|dead body)\b/i,
  },
];

export interface SafetyResult {
  ok: boolean;
  flags: string[];
  reasonCode?: string;
  detail?: string;
}

export function screenSafety(fields: {
  title: string;
  excerpt?: string | null;
  subjects?: string[];
  sourceFlags?: string[];
  /** Source-specific terms (e.g. graphic medical imagery in a medical-history collection). */
  extraTerms?: string[];
}): SafetyResult {
  if (fields.sourceFlags?.includes('nsfw')) {
    return {
      ok: false,
      flags: ['nsfw'],
      reasonCode: 'unsafe_source_flag',
      detail: 'source marked NSFW',
    };
  }
  const haystacks: [string, string][] = [
    ['title', fields.title],
    ['excerpt', fields.excerpt ?? ''],
    ['subjects', (fields.subjects ?? []).join(' · ')],
  ];
  const artContext =
    /\b(art|artwork|painting|paintings|sculpture|sculptures|drawing|drawings|lithograph|etching|portrait|statue|statues)\b/i.test(
      [fields.title, ...(fields.subjects ?? [])].join(' '),
    );
  // Only the neutral nudity terms are exempted; explicit sexual terms remain screened.
  const neutralNudity = /\b(nude|nudes|nudity|naked|topless)\b/gi;
  const rules = [...SAFETY_RULES];
  if (fields.extraTerms?.length) {
    const escaped = fields.extraTerms.map((t) =>
      t.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '\\w*'),
    );
    rules.push({
      category: 'source_terms',
      pattern: new RegExp(`\\b(${escaped.join('|')})\\b`, 'i'),
    });
  }
  for (const rule of rules) {
    for (const [where, text] of haystacks) {
      const screened =
        rule.category === 'sexual' && artContext ? text.replace(neutralNudity, '') : text;
      const m = screened.match(rule.pattern);
      if (m) {
        return {
          ok: false,
          flags: [rule.category],
          reasonCode: `unsafe_${rule.category}`,
          detail: `"${m[0]}" in ${where}`,
        };
      }
    }
  }
  return { ok: true, flags: [] };
}
