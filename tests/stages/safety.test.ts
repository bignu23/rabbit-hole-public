import { describe, expect, it } from 'vitest';
import { screenSafety } from '../../src/ingest/stages/safety.ts';

describe('screenSafety', () => {
  it('passes ordinary content', () => {
    expect(
      screenSafety({
        title: 'Theyyam of Kerala',
        excerpt: 'A ritual dance form',
        subjects: ['Theyyam'],
      }).ok,
    ).toBe(true);
  });
  it('rejects sexual content in the title', () => {
    const r = screenSafety({ title: 'Reclining nude, 1890' });
    expect(r).toMatchObject({ ok: false, reasonCode: 'unsafe_sexual' });
    expect(r.detail).toContain('title');
  });
  it('allows artistic nudity via source categories', () => {
    expect(screenSafety({ title: 'Study', subjects: ['Nude women in art'] }).ok).toBe(true);
  });
  it('rejects graphic content in the excerpt', () => {
    expect(
      screenSafety({ title: 'Battlefield', excerpt: 'Corpses lie in the field' }).reasonCode,
    ).toBe('unsafe_graphic');
  });
  it('honours source NSFW flags', () => {
    expect(screenSafety({ title: 'Anything', sourceFlags: ['nsfw'] }).reasonCode).toBe(
      'unsafe_source_flag',
    );
  });
  it('uses word boundaries (no false positives inside words)', () => {
    expect(
      screenSafety({ title: 'Nudelholz kitchen tool', excerpt: 'Sussex essex pornic' }).ok,
    ).toBe(true);
  });
});

it.each(['Nude portrait, 1890', 'Naked figure sculpture', 'Study', 'Topless statue'])(
  'allows art metadata: %s',
  (title) => {
    expect(screenSafety({ title, subjects: ['Paintings'] }).ok).toBe(true);
  },
);
it.each([
  { title: 'Pornographic painting' },
  { title: 'Nude portrait', sourceFlags: ['nsfw'] },
  { title: 'Nude portrait', excerpt: 'Graphic gore' },
  { title: 'Nude portrait', extraTerms: ['portrait'] },
])('art context does not bypass other safety rules: %j', (fields) => {
  expect(screenSafety(fields).ok).toBe(false);
});
